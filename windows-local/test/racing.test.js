'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RacingLlmProvider } = require('../src/providers/llm/racing');
const { GroqVisionLlmProvider } = require('../src/providers/llm/groq');
const { HttpError } = require('../src/providers/http');
const { createLlmProvider } = require('../src/providers');

const request = { systemPrompt: 'sys', history: [], userText: 'q', screenshots: [{ label: 's1', mimeType: 'image/jpeg', base64: 'QUJD', width: 10, height: 10 }] };
const planSaying = (text) => ({ mode: 'answer', steps: [{ say: text, screen: 1, mark: null, board: [], clearBoard: false }] });

/** A fake provider that answers after a delay and records whether it was cancelled. */
function fakeProvider(name, { delayMilliseconds = 0, failWith = null, streamFirstStep = false } = {}) {
  const record = { name, wasCalled: false, wasCancelled: false };
  record.provider = {
    generatePlan: (_request, { onStep = () => {}, cancelSignal } = {}) => new Promise((resolve, reject) => {
      record.wasCalled = true;
      cancelSignal?.addEventListener('abort', () => { record.wasCancelled = true; reject(new Error('cancelled')); });
      if (streamFirstStep) setTimeout(() => onStep(planSaying(name).steps[0]), 1);
      setTimeout(() => (failWith ? reject(failWith) : resolve(planSaying(name))), delayMilliseconds);
    }),
  };
  return record;
}

test('a fast primary wins and the backup is never asked', async () => {
  const primary = fakeProvider('gemini', { delayMilliseconds: 5 });
  const backup = fakeProvider('groq');
  const racing = new RacingLlmProvider({ primary: primary.provider, backup: backup.provider, backupDelayMilliseconds: 50 });
  assert.equal((await racing.generatePlan(request)).steps[0].say, 'gemini');
  assert.equal(backup.wasCalled, false);
});

test('a slow primary lets the backup step in, and the primary is cancelled', async () => {
  const primary = fakeProvider('gemini', { delayMilliseconds: 200 });
  const backup = fakeProvider('groq', { delayMilliseconds: 5 });
  const racing = new RacingLlmProvider({ primary: primary.provider, backup: backup.provider, backupDelayMilliseconds: 10 });
  assert.equal((await racing.generatePlan(request)).steps[0].say, 'groq');
  assert.equal(primary.wasCancelled, true);
});

test('a primary that already streamed its first step keeps the win even if it is slow to finish', async () => {
  const primary = fakeProvider('gemini', { delayMilliseconds: 60, streamFirstStep: true });
  const backup = fakeProvider('groq', { delayMilliseconds: 1 });
  const racing = new RacingLlmProvider({ primary: primary.provider, backup: backup.provider, backupDelayMilliseconds: 20 });
  const streamedSteps = [];
  const plan = await racing.generatePlan(request, { onStep: (step) => streamedSteps.push(step.say) });
  assert.equal(plan.steps[0].say, 'gemini');
  assert.deepEqual(streamedSteps, ['gemini']);
  assert.equal(backup.wasCalled, false);
});

test('a failing primary starts the backup at once; when both fail the Gemini error is reported', async () => {
  const backup = fakeProvider('groq', { delayMilliseconds: 1 });
  const racing = new RacingLlmProvider({ primary: fakeProvider('gemini', { failWith: new Error('overloaded') }).provider, backup: backup.provider, backupDelayMilliseconds: 10000 });
  assert.equal((await racing.generatePlan(request)).steps[0].say, 'groq');
  const bothFailing = new RacingLlmProvider({
    primary: fakeProvider('gemini', { failWith: new Error('overloaded') }).provider,
    backup: fakeProvider('groq', { failWith: new Error('groq down') }).provider,
    backupDelayMilliseconds: 10000,
  });
  await assert.rejects(() => bothFailing.generatePlan(request), /overloaded/);
});

test('a missing Groq model (404) turns the backup off instead of failing every question', async () => {
  const racing = new RacingLlmProvider({
    primary: fakeProvider('gemini', { delayMilliseconds: 30 }).provider,
    backup: fakeProvider('groq', { failWith: new HttpError('HTTP 404: model not found', 404) }).provider,
    backupDelayMilliseconds: 1,
  });
  assert.equal((await racing.generatePlan(request)).steps[0].say, 'gemini');
  assert.equal(racing.isBackupDisabled, true);
});

test('groq vision sends the image as a data URL, asks for no reasoning, and strips think tags', async () => {
  let sentBody = null;
  const groq = new GroqVisionLlmProvider({
    apiKey: 'G', model: 'vision-model',
    fetchImplementation: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '<think>hmm</think>{"steps":[{"say":"hi"}]}' } }] }) };
    },
  });
  const plan = await groq.generatePlan(request);
  assert.equal(plan.steps[0].say, 'hi');
  assert.equal(sentBody.reasoning_effort, 'none');
  assert.equal(sentBody.messages.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});

test('the factory races Gemini against Groq only when a Groq key is set', () => {
  assert.equal(createLlmProvider({ GEMINI_API_KEY: 'A' }).constructor.name, 'GeminiLlmProvider');
  assert.equal(createLlmProvider({ GEMINI_API_KEY: 'A', GROQ_API_KEY: 'B' }).constructor.name, 'RacingLlmProvider');
  assert.equal(createLlmProvider({ GEMINI_API_KEY: 'A', GROQ_API_KEY: 'B', GROQ_VISION_MODEL: 'none' }).constructor.name, 'GeminiLlmProvider');
  assert.equal(createLlmProvider({ LLM_PROVIDER: 'groq', GROQ_API_KEY: 'B' }).constructor.name, 'GroqVisionLlmProvider');
});
