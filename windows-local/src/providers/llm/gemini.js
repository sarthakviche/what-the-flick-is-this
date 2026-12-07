'use strict';
const { RESPONSE_JSON_SCHEMA, toGeminiSchema, parsePlanFromText, extractCompletedRawSteps, normalizeStep, RESPONSE_MODES } = require('../../core/schema');
const { postToGeminiWithFallback } = require('../geminiRequest');

/**
 * Gemini via the REST endpoints. REST instead of an SDK keeps dependencies at zero and makes the
 * request easy to unit test.
 * Free tier keys are rate limited or hit "high demand" 503s, so geminiRequest retries and walks the fallback models.
 *
 * The answer is streamed: every step is handed to onStep as soon as its JSON object is complete,
 * so the app can speak step 1 while Gemini is still writing the rest.
 */
class GeminiLlmProvider {
  constructor({ apiKey, model, fallbackModels = [], fetchImplementation = fetch, retryDelayMilliseconds = 1500 }) {
    if (!apiKey) throw new Error('GEMINI_API_KEY is missing. Get a free key at https://aistudio.google.com/apikey');
    this.apiKey = apiKey;
    this.modelsToTry = [model, ...fallbackModels].filter(Boolean);
    this.fetchImplementation = fetchImplementation;
    this.retryDelayMilliseconds = retryDelayMilliseconds;
  }

  buildRequestBody({ systemPrompt, history, userText, screenshots }) {
    const historyContents = history.map((turn) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.text }],
    }));
    const currentParts = [];
    for (const screenshot of screenshots) {
      currentParts.push({ text: screenshot.label });
      currentParts.push({ inlineData: { mimeType: screenshot.mimeType, data: screenshot.base64 } });
    }
    currentParts.push({ text: userText });
    return {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [...historyContents, { role: 'user', parts: currentParts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: toGeminiSchema(RESPONSE_JSON_SCHEMA),
        temperature: 0.4,
        // Explaining a slide needs no long hidden reasoning. Without this, Flash spent over 1,000
        // "thinking" tokens and 39 s on one answer. Models that reject it are retried without it.
        thinkingConfig: { thinkingLevel: 'low' },
      },
    };
  }

  /**
   * options.onStep(step) is called for each step as soon as it is complete (streaming).
   * options.cancelSignal stops the request, for example when another provider answered first.
   * Returns the whole plan. Its steps are exactly the steps given to onStep, in order, unless
   * the reply was not JSON at all (then onStep was never called and the plan is plain speech).
   */
  async generatePlan(request, { onStep = () => {}, cancelSignal = null } = {}) {
    const parseOptions = { screenshotSizes: request.screenshots };
    let receivedText = '';
    let currentModelName = null;
    let rawStepsHandedOutCount = 0;
    const stepsHandedOut = [];

    const handOutNewSteps = (completedRawSteps) => {
      for (const rawStep of completedRawSteps.slice(rawStepsHandedOutCount)) {
        rawStepsHandedOutCount += 1;
        const step = normalizeStep(rawStep, parseOptions);
        if (!step) continue;
        stepsHandedOut.push(step);
        onStep(step);
      }
    };

    return postToGeminiWithFallback({
      apiKey: this.apiKey,
      modelsToTry: this.modelsToTry,
      body: this.buildRequestBody(request),
      fetchImplementation: this.fetchImplementation,
      retryDelayMilliseconds: this.retryDelayMilliseconds,
      cancelSignal,
      onStreamEvent: (eventJson, modelName) => {
        // A retry on another model starts a fresh answer. (Steps are only handed out from a
        // stream that is running, and a stream that broke half way is not retried.)
        if (modelName !== currentModelName) { currentModelName = modelName; receivedText = ''; }
        const eventParts = eventJson?.candidates?.[0]?.content?.parts || [];
        receivedText += eventParts.map((part) => (part.thought ? '' : part.text || '')).join('');
        handOutNewSteps(extractCompletedRawSteps(receivedText));
      },
      readResponse: () => {
        if (!receivedText.trim()) throw new Error('Gemini returned no text. Try asking again.');
        const fullPlan = parsePlanFromText(receivedText, parseOptions);
        if (stepsHandedOut.length === 0 && rawStepsHandedOutCount === 0) return fullPlan;
        // Steps the incremental scan missed (should be rare) are handed out now, in order.
        try {
          const parsedReply = JSON.parse(receivedText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
          handOutNewSteps(Array.isArray(parsedReply.steps) ? parsedReply.steps : []);
        } catch (_ignored) {
          // The reply was cut off; keep the steps that already arrived.
        }
        return { mode: RESPONSE_MODES.includes(fullPlan.mode) ? fullPlan.mode : 'answer', steps: stepsHandedOut };
      },
    });
  }
}

module.exports = { GeminiLlmProvider };
