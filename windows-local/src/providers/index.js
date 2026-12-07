'use strict';
const { GeminiLlmProvider } = require('./llm/gemini');
const { OllamaLlmProvider } = require('./llm/ollama');
const { GroqVisionLlmProvider, DEFAULT_GROQ_VISION_MODEL } = require('./llm/groq');
const { RacingLlmProvider, DEFAULT_BACKUP_DELAY_MILLISECONDS } = require('./llm/racing');
const { GeminiSttProvider } = require('./stt/gemini');
const { FasterWhisperSttProvider } = require('./stt/fasterWhisper');
const { GroqSttProvider } = require('./stt/groq');
const { SapiTtsProvider } = require('./tts/sapi');
const { KokoroTtsProvider } = require('./tts/kokoro');
const { PiperTtsProvider } = require('./tts/piper');
const { SilentTtsProvider } = require('./tts/none');

const { DEFAULT_GEMINI_MODEL, parseModelList, buildModelsToTry } = require('./geminiRequest');

/** Provider factories. To add a provider: write one file implementing the interface and add one line here. */
function createGroqVisionProvider(env) {
  return new GroqVisionLlmProvider({ apiKey: env.GROQ_API_KEY, model: env.GROQ_VISION_MODEL || DEFAULT_GROQ_VISION_MODEL });
}

/** True when a Groq key exists and the Groq vision backup was not switched off (GROQ_VISION_MODEL=none). */
function isGroqBackupEnabled(env) {
  return Boolean(env.GROQ_API_KEY) && String(env.GROQ_VISION_MODEL || '').toLowerCase() !== 'none';
}

function createLlmProvider(env, log = () => {}) {
  const providerName = (env.LLM_PROVIDER || 'gemini').toLowerCase();
  if (providerName === 'gemini') {
    const geminiProvider = new GeminiLlmProvider({
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      fallbackModels: buildModelsToTry(env.GEMINI_MODEL, parseModelList(env.GEMINI_FALLBACK_MODELS)).slice(1),
    });
    if (!isGroqBackupEnabled(env)) return geminiProvider;
    // With a Groq key, Groq steps in when free Gemini is slow or overloaded.
    const configuredDelay = Number(env.BACKUP_AFTER_MILLISECONDS);
    return new RacingLlmProvider({
      primary: geminiProvider,
      backup: createGroqVisionProvider(env),
      backupDelayMilliseconds: Number.isFinite(configuredDelay) && configuredDelay >= 0 && env.BACKUP_AFTER_MILLISECONDS !== '' ? configuredDelay : DEFAULT_BACKUP_DELAY_MILLISECONDS,
      log,
    });
  }
  if (providerName === 'groq') return createGroqVisionProvider(env);
  if (providerName === 'ollama') {
    return new OllamaLlmProvider({
      host: env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      model: env.OLLAMA_MODEL || 'qwen3-vl:8b',
      boxOrder: env.OLLAMA_BOX_ORDER || 'yxyx',
    });
  }
  throw new Error(`Unknown LLM_PROVIDER "${providerName}". Use gemini, groq or ollama.`);
}

/** "auto" uses Groq's free Whisper when a Groq key exists, so voice input does not spend Gemini quota. */
function resolveSttProviderName(env) {
  const requestedName = (env.STT_PROVIDER || 'auto').toLowerCase();
  if (requestedName !== 'auto') return requestedName;
  return env.GROQ_API_KEY ? 'groq' : 'gemini';
}

function createSttProvider(env) {
  const providerName = resolveSttProviderName(env);
  if (providerName === 'none') return null;
  if (providerName === 'gemini') {
    const sttModel = env.GEMINI_STT_MODEL || env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    return new GeminiSttProvider({
      apiKey: env.GEMINI_API_KEY,
      model: sttModel,
      fallbackModels: buildModelsToTry(sttModel, parseModelList(env.GEMINI_FALLBACK_MODELS)).slice(1),
    });
  }
  if (providerName === 'groq') return new GroqSttProvider({ apiKey: env.GROQ_API_KEY });
  if (providerName === 'faster-whisper') {
    return new FasterWhisperSttProvider({
      sidecarUrl: env.WHISPER_SIDECAR_URL || 'http://127.0.0.1:8765',
      pythonBinary: env.PYTHON_BIN || 'python',
      modelName: env.WHISPER_MODEL || 'small.en',
    });
  }
  throw new Error(`Unknown STT_PROVIDER "${providerName}". Use auto, gemini, groq, faster-whisper or none.`);
}

/**
 * kokoroCollaborators ({ startWorker, playWav, stopPlayback }) come from the Electron main process.
 * Without them (tests, doctor) "kokoro" falls back to the Windows voice.
 */
function createTtsProvider(env, log, kokoroCollaborators = null) {
  const providerName = (env.TTS_PROVIDER || 'kokoro').toLowerCase();
  const windowsVoice = () => new SapiTtsProvider({ rate: Number(env.SAPI_RATE || 1), voiceName: env.SAPI_VOICE || '' });
  if (providerName === 'none') return new SilentTtsProvider({ log });
  if (providerName === 'sapi') return windowsVoice();
  if (providerName === 'kokoro') {
    if (!kokoroCollaborators) return windowsVoice();
    return new KokoroTtsProvider({ ...kokoroCollaborators, fallbackProvider: windowsVoice(), log });
  }
  if (providerName === 'piper') return new PiperTtsProvider({ piperExecutable: env.PIPER_EXE, modelPath: env.PIPER_MODEL });
  throw new Error(`Unknown TTS_PROVIDER "${providerName}". Use kokoro, sapi, piper or none.`);
}

module.exports = { DEFAULT_GEMINI_MODEL, isGroqBackupEnabled, resolveSttProviderName, createLlmProvider, createSttProvider, createTtsProvider };
