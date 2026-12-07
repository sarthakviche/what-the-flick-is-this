'use strict';
const { HttpError, RETRYABLE_STATUSES, postJson, postJsonForServerSentEvents, sleep } = require('./http');

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
// Free tier daily quotas are per model and Flash-Lite's is far larger than Flash's (reported around
// 500 vs 20 requests a day in late 2026), so Flash-Lite answers by default and Flash is the backup.
// The "latest" aliases follow Google's current models; a retired id answers 404 and is skipped.
const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';
const DEFAULT_GEMINI_FALLBACK_MODELS = ['gemini-flash-latest'];
const ATTEMPTS_PER_MODEL = 2; // rounds through the model list
// Every attempt, failed or not, counts against the free quota, so one question never makes more than this.
const MAXIMUM_ATTEMPTS_PER_QUESTION = 3;

let notifyRequestSent = () => {};
/** Lets the app count Gemini requests (shown in the panel as "gemini calls today"). */
function setGeminiRequestListener(listener) {
  notifyRequestSent = typeof listener === 'function' ? listener : () => {};
}

function parseModelList(commaSeparatedModels) {
  return String(commaSeparatedModels || '').split(',').map((modelName) => modelName.trim()).filter(Boolean);
}

/** Main model first, then the user's fallbacks, then our defaults, without duplicates. */
function buildModelsToTry(mainModel, userFallbackModels = []) {
  return [...new Set([mainModel || DEFAULT_GEMINI_MODEL, ...userFallbackModels, ...DEFAULT_GEMINI_FALLBACK_MODELS])];
}

/** Explains the last failure in words a student can act on. */
function describeFinalFailure(lastError) {
  if (lastError instanceof HttpError && (lastError.status === 503 || lastError.status === 500)) {
    return new Error('Google\'s Gemini servers are overloaded right now (your key is fine). Wait a minute and ask again.');
  }
  if (lastError instanceof HttpError && lastError.status === 429) {
    return new Error('You hit the Gemini free tier limit for now. Wait a minute and ask again.');
  }
  return lastError;
}

/**
 * Some models do not accept every thinking setting and answer 400 naming it. Then the same model
 * is asked again without the setting.
 */
function isRejectedThinkingSetting(error, requestBody) {
  return error instanceof HttpError && error.status === 400 && Boolean(requestBody?.generationConfig?.thinkingConfig) && /thinking/i.test(error.message);
}

function withoutThinkingSetting(requestBody) {
  const { thinkingConfig: _removedThinkingConfig, ...generationConfigWithoutThinking } = requestBody.generationConfig;
  return { ...requestBody, generationConfig: generationConfigWithoutThinking };
}

/** One request to one model, streamed when onStreamEvent is given. */
async function sendOneGeminiRequest({ apiKey, modelName, requestBody, readResponse, onStreamEvent, fetchImplementation, timeoutMilliseconds, cancelSignal }) {
  notifyRequestSent(modelName);
  const modelUrl = `${GEMINI_BASE_URL}/models/${encodeURIComponent(modelName)}`;
  const headers = { 'x-goog-api-key': apiKey };
  if (onStreamEvent) {
    await postJsonForServerSentEvents({
      url: `${modelUrl}:streamGenerateContent?alt=sse`,
      headers,
      body: requestBody,
      onEvent: (eventJson) => onStreamEvent(eventJson, modelName),
      fetchImplementation,
      timeoutMilliseconds,
      cancelSignal,
    });
    return readResponse(null, modelName);
  }
  const responseJson = await postJson({ url: `${modelUrl}:generateContent`, headers, body: requestBody, fetchImplementation, timeoutMilliseconds, cancelSignal });
  return readResponse(responseJson, modelName);
}

/**
 * Free tier Gemini often answers 503 "high demand" or 429. We wait briefly and move to the next
 * model, with at most MAXIMUM_ATTEMPTS_PER_QUESTION failed tries in total. A 404 means the model id
 * is retired, so we skip it for the rest of the question.
 * readResponse(responseJson, modelName) turns the JSON into the caller's result.
 * With onStreamEvent the answer is streamed: onStreamEvent(eventJson, modelName) gets every piece
 * as it arrives, and readResponse(null, modelName) is called once the stream has ended.
 */
async function postToGeminiWithFallback({ apiKey, modelsToTry, body, readResponse, onStreamEvent = null, fetchImplementation = fetch, retryDelayMilliseconds = 1500, timeoutMilliseconds, cancelSignal = null }) {
  let lastError = null;
  let attemptsMade = 0;
  let requestBody = body;
  const retiredModels = new Set();
  // Busy servers are usually busy per model, so a 503 moves straight to the next model. If every
  // model was busy we go round once more, until the per question cap is reached.
  for (let roundNumber = 0; roundNumber < ATTEMPTS_PER_MODEL; roundNumber += 1) {
    for (const modelName of modelsToTry) {
      if (retiredModels.has(modelName)) continue;
      if (attemptsMade >= MAXIMUM_ATTEMPTS_PER_QUESTION) throw describeFinalFailure(lastError);
      try {
        return await sendOneGeminiRequest({ apiKey, modelName, requestBody, readResponse, onStreamEvent, fetchImplementation, timeoutMilliseconds, cancelSignal });
      } catch (firstError) {
        let error = firstError;
        if (isRejectedThinkingSetting(error, requestBody)) {
          // Ask the same model again without the thinking setting. A 400 uses no quota.
          requestBody = withoutThinkingSetting(requestBody);
          try {
            return await sendOneGeminiRequest({ apiKey, modelName, requestBody, readResponse, onStreamEvent, fetchImplementation, timeoutMilliseconds, cancelSignal });
          } catch (secondError) {
            error = secondError;
          }
        }
        const isRetiredModel = error instanceof HttpError && error.status === 404;
        const isRetryable = error instanceof HttpError && RETRYABLE_STATUSES.has(error.status);
        if (isRetiredModel) {
          // An unknown model id uses no quota, so it does not count towards the cap.
          retiredModels.add(modelName);
          lastError = lastError || error;
          continue;
        }
        if (!isRetryable) throw error;
        attemptsMade += 1;
        lastError = error;
        await sleep(retryDelayMilliseconds);
      }
    }
  }
  throw describeFinalFailure(lastError);
}

module.exports = {
  GEMINI_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_FALLBACK_MODELS,
  MAXIMUM_ATTEMPTS_PER_QUESTION,
  setGeminiRequestListener,
  parseModelList,
  buildModelsToTry,
  postToGeminiWithFallback,
};
