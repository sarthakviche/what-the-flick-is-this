'use strict';
/**
 * Microphone capture for push to talk.
 *
 * "Keep the mic ready" mode (default) opens the microphone once and leaves it open, which removes
 * the 0.2 to 0.5 s start-up that used to clip the first word. It also keeps the last
 * PRE_ROLL_MILLISECONDS of audio, so a word started a moment before the keys went down is still
 * heard. Nothing is recorded or sent while the keys are up; that audio only lives in this small
 * rolling buffer and teaches the speech detector how loud the room is.
 *
 * On stop it replies { wavBytes, hasSpeech, speechDetails }. hasSpeech=false means the press was
 * an accident and the app does nothing with it.
 */
const PRE_ROLL_MILLISECONDS = 250;
const BUFFER_SIZE_IN_SAMPLES = 2048; // about 43 ms at 48 kHz, fine grained enough for speech detection

let audioContext = null;
let mediaStream = null;
let processorNode = null;
let isRecording = false;
let shouldKeepMicReady = false;
let recordedChunks = [];
let preRollChunks = [];
let openMicrophonePromise = null;
const speechDetector = window.createSpeechDetector();

function preRollChunkLimit() {
  const sampleRate = audioContext ? audioContext.sampleRate : 48000;
  return Math.max(1, Math.round((PRE_ROLL_MILLISECONDS / 1000) * sampleRate / BUFFER_SIZE_IN_SAMPLES));
}

function handleAudioBuffer(event) {
  const samples = new Float32Array(event.inputBuffer.getChannelData(0));
  if (isRecording) {
    recordedChunks.push(samples);
    speechDetector.addRecordedAudio(samples, audioContext.sampleRate);
    return;
  }
  speechDetector.learnBackgroundNoise(samples);
  preRollChunks.push(samples);
  if (preRollChunks.length > preRollChunkLimit()) preRollChunks.shift();
}

function openMicrophone() {
  if (audioContext) return Promise.resolve();
  if (openMicrophonePromise) return openMicrophonePromise;
  openMicrophonePromise = (async () => {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    audioContext = new AudioContext();
    const sourceNode = audioContext.createMediaStreamSource(mediaStream);
    // ScriptProcessor is deprecated but works everywhere in Electron and needs no extra worklet file.
    processorNode = audioContext.createScriptProcessor(BUFFER_SIZE_IN_SAMPLES, 1, 1);
    processorNode.onaudioprocess = handleAudioBuffer;
    sourceNode.connect(processorNode);
    processorNode.connect(audioContext.destination);
  })().finally(() => { openMicrophonePromise = null; });
  return openMicrophonePromise;
}

async function closeMicrophone() {
  processorNode?.disconnect();
  mediaStream?.getTracks().forEach((track) => track.stop());
  const closingContext = audioContext;
  audioContext = null; mediaStream = null; processorNode = null;
  preRollChunks = [];
  await closingContext?.close();
}

async function startRecording() {
  // When the mic was already open, the moment just before the key press is kept too.
  recordedChunks = audioContext ? [...preRollChunks] : [];
  speechDetector.startRecording();
  isRecording = true;
  await openMicrophone();
}

async function stopRecording() {
  if (openMicrophonePromise) await openMicrophonePromise.catch(() => {});
  isRecording = false;
  const sampleRate = audioContext ? audioContext.sampleRate : 48000;
  const wavBytes = recordedChunks.length ? window.wavEncoder.encodeWav(recordedChunks, sampleRate) : new Uint8Array(0);
  recordedChunks = [];
  window.flick.send('recorder:result', { wavBytes, hasSpeech: speechDetector.hasSpeech(), speechDetails: speechDetector.describe() });
  if (!shouldKeepMicReady) await closeMicrophone();
}

window.flick.on('recorder:keep-ready', (keepReady) => {
  shouldKeepMicReady = keepReady === true;
  if (shouldKeepMicReady) openMicrophone().catch((error) => console.error(error));
  else if (!isRecording) closeMicrophone();
});
window.flick.on('recorder:start', () => {
  startRecording().catch((error) => {
    console.error(error);
    isRecording = false;
    window.flick.send('recorder:result', { wavBytes: new Uint8Array(0), hasSpeech: false, speechDetails: { error: error.message } });
  });
});
window.flick.on('recorder:stop', () => { stopRecording(); });
