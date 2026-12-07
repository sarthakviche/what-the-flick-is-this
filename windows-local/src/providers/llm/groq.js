'use strict';
const { HttpError, postJson } = require('../http');
const { parsePlanFromText } = require('../../core/schema');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
// Groq shut down Llama 4 Scout in July 2026. Qwen3.8-27B reads slides in about 2 s (checked December 2026).
// Groq changes models often, so this is a setting (GROQ_VISION_MODEL) and the keys page checks it exists.
const DEFAULT_GROQ_VISION_MODEL = 'qwen/qwen3.8-27b';
const MAXIMUM_IMAGES_PER_REQUEST = 3;

/**
 * Vision answers from Groq's free tier (OpenAI compatible API). Groq is usually much faster than
 * free Gemini, but its vision models are weaker at reading slides, so it is used as the backup
 * that answers when Gemini is slow (see racing.js).
 */
class GroqVisionLlmProvider {
  constructor({ apiKey, model = DEFAULT_GROQ_VISION_MODEL, fetchImplementation = fetch, timeoutMilliseconds = 30000 }) {
    if (!apiKey) throw new Error('GROQ_API_KEY is missing. Get a free key at https://console.groq.com/keys');
    this.apiKey = apiKey;
    this.model = model;
    this.fetchImplementation = fetchImplementation;
    this.timeoutMilliseconds = timeoutMilliseconds;
  }

  buildRequestBody({ systemPrompt, history, userText, screenshots }, { includeReasoningSetting = true } = {}) {
    const currentContent = [];
    for (const screenshot of screenshots.slice(0, MAXIMUM_IMAGES_PER_REQUEST)) {
      currentContent.push({ type: 'text', text: screenshot.label });
      currentContent.push({ type: 'image_url', image_url: { url: `data:${screenshot.mimeType};base64,${screenshot.base64}` } });
    }
    currentContent.push({ type: 'text', text: userText });
    const requestBody = {
      model: this.model,
      messages: [
        // Gemini gets a JSON schema; here the prompt alone asks for JSON and parsePlanFromText tolerates chatter.
        { role: 'system', content: `${systemPrompt}\n\nReply with only the JSON object, nothing before or after it.` },
        ...history.map((turn) => ({ role: turn.role === 'assistant' ? 'assistant' : 'user', content: turn.text })),
        { role: 'user', content: currentContent },
      ],
      temperature: 0.4,
      max_completion_tokens: 2048,
    };
    // Qwen models think out loud before answering unless told not to, which costs seconds.
    if (includeReasoningSetting) requestBody.reasoning_effort = 'none';
    return requestBody;
  }

  async sendRequest(requestBody, cancelSignal) {
    return postJson({
      url: GROQ_CHAT_URL,
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: requestBody,
      fetchImplementation: this.fetchImplementation,
      timeoutMilliseconds: this.timeoutMilliseconds,
      cancelSignal,
    });
  }

  async generatePlan(request, { cancelSignal = null } = {}) {
    let responseJson;
    try {
      responseJson = await this.sendRequest(this.buildRequestBody(request), cancelSignal);
    } catch (error) {
      // A model that does not know the reasoning setting answers 400; ask once more without it.
      if (!(error instanceof HttpError && error.status === 400 && /reasoning/i.test(error.message))) throw error;
      responseJson = await this.sendRequest(this.buildRequestBody(request, { includeReasoningSetting: false }), cancelSignal);
    }
    const replyText = String(responseJson?.choices?.[0]?.message?.content || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
    if (!replyText) throw new Error('Groq returned no text.');
    return parsePlanFromText(replyText, { screenshotSizes: request.screenshots });
  }
}

module.exports = { GroqVisionLlmProvider, DEFAULT_GROQ_VISION_MODEL, GROQ_CHAT_URL };
