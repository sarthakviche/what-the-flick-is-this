'use strict';
const { DEFAULT_GROQ_VISION_MODEL } = require('../providers/llm/groq');
const { RESPONSE_JSON_SCHEMA, toGeminiSchema } = require('../core/schema');
const { buildModelsToTry, postToGeminiWithFallback } = require('../providers/geminiRequest');
const { HttpError } = require('../providers/http');

/** Turns a Gemini/Groq error status into a sentence a non-developer can act on. */
function explainHttpStatus(serviceName, status, bodyText) {
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(bodyText)) return `${serviceName} says this key is not valid. Copy it again, the whole thing.`;
  if (status === 401 || status === 403) return `${serviceName} rejected the key (HTTP ${status}). Copy it again or make a new one.`;
  if (status === 404) return `${serviceName} does not know that model id. Clear the model box to use the default.`;
  if (status === 429) return `The key works, but ${serviceName} says you are rate limited right now. Wait a minute.`;
  return `${serviceName} returned HTTP ${status}: ${bodyText.slice(0, 160)}`;
}

/**
 * One tiny structured-output call, the same shape the real app uses, with the same model fallbacks.
 * 503 "high demand" and 429 mean Google accepted the key and is only busy, so they count as a working key.
 */
async function checkGeminiKey({ apiKey, modelName }) {
  if (!apiKey) return { isOk: false, message: 'No Gemini key yet. Follow the steps below to get a free one.' };
  try {
    const answeringModel = await postToGeminiWithFallback({
      apiKey,
      modelsToTry: buildModelsToTry(modelName),
      body: {
        contents: [{ role: 'user', parts: [{ text: 'Say hi in one step.' }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: toGeminiSchema(RESPONSE_JSON_SCHEMA) },
      },
      readResponse: (_responseJson, respondingModelName) => respondingModelName,
      retryDelayMilliseconds: 800,
      timeoutMilliseconds: 30000,
    });
    return { isOk: true, message: `Gemini key works (model ${answeringModel}).` };
  } catch (error) {
    if (error instanceof HttpError) return { isOk: false, message: explainHttpStatus('Gemini', error.status, error.message) };
    if (/overloaded|free tier limit/.test(error.message)) return { isOk: true, message: `your key is accepted, but ${error.message.charAt(0).toLowerCase()}${error.message.slice(1)}` };
    return { isOk: false, message: `Could not reach Gemini: ${error.message}` };
  }
}

/** Groq keys are checked by listing models, which costs nothing. */
/** Also checks that the Groq vision model used as the fast backup still exists (Groq renames models often). */
async function checkGroqKey({ apiKey, visionModel = DEFAULT_GROQ_VISION_MODEL }) {
  if (!apiKey) return { isOk: false, message: 'No Groq key. That is fine, it is optional.' };
  try {
    const response = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    });
    const bodyText = await response.text();
    if (!response.ok) return { isOk: false, message: explainHttpStatus('Groq', response.status, bodyText) };
    const availableModelIds = (JSON.parse(bodyText).data || []).map((model) => model.id);
    const chosenVisionModel = visionModel || DEFAULT_GROQ_VISION_MODEL;
    if (chosenVisionModel.toLowerCase() === 'none' || availableModelIds.includes(chosenVisionModel)) {
      return { isOk: true, message: 'Groq key works. Fast voice input is on, and Groq steps in when Gemini is slow.' };
    }
    const visionLookingModels = availableModelIds.filter((modelId) => /vision|vl|qwen|scout|maverick|llava/i.test(modelId));
    return {
      isOk: true,
      message: `Groq key works for voice input, but the backup model "${chosenVisionModel}" is not on Groq any more. `
        + (visionLookingModels.length ? `Try one of these in "groq backup model": ${visionLookingModels.join(', ')}.` : 'Groq lists no vision model right now, so Gemini answers alone.'),
    };
    return { isOk: false, message: explainHttpStatus('Groq', response.status, bodyText) };
  } catch (error) {
    return { isOk: false, message: `Could not reach Groq: ${error.message}` };
  }
}

module.exports = { checkGeminiKey, checkGroqKey };
