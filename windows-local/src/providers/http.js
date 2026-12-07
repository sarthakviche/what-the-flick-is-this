'use strict';

/** Error carrying the HTTP status so callers can decide whether to retry or fall back. */
class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Thrown when the caller cancelled the request on purpose (for example the other side of a race won). */
class RequestCancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'RequestCancelledError';
  }
}

/** The timeout signal, combined with the caller's cancel signal when there is one. */
function buildRequestSignal(timeoutMilliseconds, cancelSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMilliseconds);
  return cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
}

/** Sends the POST and turns network failures into errors a student can act on. */
async function sendPostRequest({ url, headers, body, fetchImplementation, timeoutMilliseconds, cancelSignal }) {
  try {
    return await fetchImplementation(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: buildRequestSignal(timeoutMilliseconds, cancelSignal),
    });
  } catch (error) {
    if (cancelSignal?.aborted) throw new RequestCancelledError();
    const host = new URL(url).host;
    const reason = error.name === 'TimeoutError' ? 'timed out' : 'could not connect';
    throw new Error(`Request to ${host} ${reason}. Check your internet connection or firewall (or that Ollama is running).`);
  }
}

/** POSTs JSON and returns parsed JSON. Redacts nothing, so never log request headers. */
async function postJson({ url, headers, body, fetchImplementation = fetch, timeoutMilliseconds = 60000, cancelSignal = null }) {
  const response = await sendPostRequest({ url, headers, body, fetchImplementation, timeoutMilliseconds, cancelSignal });
  const responseText = await response.text();
  if (!response.ok) throw new HttpError(`HTTP ${response.status}: ${responseText.slice(0, 300)}`, response.status);
  return JSON.parse(responseText);
}

/**
 * POSTs JSON and reads a server-sent events reply, calling onEvent(parsedJson) for every
 * "data:" line as it arrives. Errors in the HTTP status are thrown before any event, so the
 * caller can still retry or fall back to another model.
 */
async function postJsonForServerSentEvents({ url, headers, body, onEvent, fetchImplementation = fetch, timeoutMilliseconds = 60000, cancelSignal = null }) {
  const response = await sendPostRequest({ url, headers, body, fetchImplementation, timeoutMilliseconds, cancelSignal });
  if (!response.ok) {
    const responseText = await response.text();
    throw new HttpError(`HTTP ${response.status}: ${responseText.slice(0, 300)}`, response.status);
  }
  const textDecoder = new TextDecoder();
  let unfinishedLine = '';
  const handleLine = (line) => {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith('data:')) return;
    const eventData = trimmedLine.slice('data:'.length).trim();
    if (eventData === '' || eventData === '[DONE]') return;
    onEvent(JSON.parse(eventData));
  };
  try {
    for await (const bodyChunk of response.body) {
      const receivedLines = (unfinishedLine + textDecoder.decode(bodyChunk, { stream: true })).split('\n');
      unfinishedLine = receivedLines.pop();
      for (const line of receivedLines) handleLine(line);
    }
  } catch (error) {
    if (cancelSignal?.aborted) throw new RequestCancelledError();
    throw error;
  }
  handleLine(unfinishedLine);
}

module.exports = { HttpError, RequestCancelledError, RETRYABLE_STATUSES, postJson, postJsonForServerSentEvents, sleep };
