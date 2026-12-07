'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpeechDetector } = require('../src/renderer/recorder/speechDetector');

const SAMPLE_RATE = 48000;
/** 2048 samples (about 43 ms) of a tone at the given loudness, like one microphone buffer. */
function audioBuffer(amplitude) {
  const samples = new Float32Array(2048);
  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) samples[sampleIndex] = amplitude * Math.sin(sampleIndex / 8);
  return samples;
}

test('silence and a quiet room are not speech, so an accidental press sends nothing', () => {
  const detector = createSpeechDetector();
  for (let bufferIndex = 0; bufferIndex < 20; bufferIndex += 1) detector.learnBackgroundNoise(audioBuffer(0.003));
  detector.startRecording();
  for (let bufferIndex = 0; bufferIndex < 30; bufferIndex += 1) detector.addRecordedAudio(audioBuffer(0.004), SAMPLE_RATE);
  assert.equal(detector.hasSpeech(), false);
});

test('a short click is not speech, but a spoken word is', () => {
  const detector = createSpeechDetector();
  detector.startRecording();
  detector.addRecordedAudio(audioBuffer(0.3), SAMPLE_RATE); // one 43 ms click
  assert.equal(detector.hasSpeech(), false);
  for (let bufferIndex = 0; bufferIndex < 6; bufferIndex += 1) detector.addRecordedAudio(audioBuffer(0.08), SAMPLE_RATE);
  assert.equal(detector.hasSpeech(), true);
});

test('in a noisy room speech has to stand out from the background noise', () => {
  const detector = createSpeechDetector();
  for (let bufferIndex = 0; bufferIndex < 40; bufferIndex += 1) detector.learnBackgroundNoise(audioBuffer(0.03));
  detector.startRecording();
  for (let bufferIndex = 0; bufferIndex < 10; bufferIndex += 1) detector.addRecordedAudio(audioBuffer(0.04), SAMPLE_RATE);
  assert.equal(detector.hasSpeech(), false, 'the room noise itself is not a question');
  detector.startRecording();
  for (let bufferIndex = 0; bufferIndex < 10; bufferIndex += 1) detector.addRecordedAudio(audioBuffer(0.2), SAMPLE_RATE);
  assert.equal(detector.hasSpeech(), true);
});
