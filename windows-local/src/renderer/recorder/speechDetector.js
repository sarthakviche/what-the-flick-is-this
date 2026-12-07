'use strict';
/**
 * Decides whether a push-to-talk recording contains any speech, so an accidental key press does
 * nothing: no transcription request, no screenshot sent, no answer.
 *
 * It measures the loudness (root mean square) of each audio buffer. A buffer counts as "loud" when
 * it is clearly above both a fixed minimum and the room's background noise, which is learned from
 * audio heard while the keys are not held. A recording has speech when it has enough loud audio in
 * total (a short click or a cough is not enough).
 *
 * Works in the recorder page (window.createSpeechDetector) and in Node tests (module.exports).
 */
(function exposeSpeechDetector(globalScope) {
  const DEFAULT_SETTINGS = {
    // About -38 dBFS. Normal speech near a laptop mic is well above this, a quiet room well below.
    minimumLoudLevel: 0.012,
    // Speech must be this many times louder than the background noise.
    backgroundNoiseMultiplier: 3,
    // Total loud audio needed. One syllable is roughly 150 to 250 ms.
    minimumLoudMilliseconds: 180,
  };

  function measureLoudness(samples) {
    if (!samples || samples.length === 0) return 0;
    let sumOfSquares = 0;
    for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) sumOfSquares += samples[sampleIndex] * samples[sampleIndex];
    return Math.sqrt(sumOfSquares / samples.length);
  }

  function createSpeechDetector(overrides = {}) {
    const settings = { ...DEFAULT_SETTINGS, ...overrides };
    let backgroundNoiseLevel = 0;
    let loudMillisecondsInRecording = 0;

    return {
      /** Audio heard while the keys are up teaches the detector how loud the room is. */
      learnBackgroundNoise(samples) {
        const loudness = measureLoudness(samples);
        // Slow moving average, so one loud moment in the room does not raise the bar for long.
        backgroundNoiseLevel = backgroundNoiseLevel === 0 ? loudness : backgroundNoiseLevel * 0.95 + loudness * 0.05;
      },
      startRecording() {
        loudMillisecondsInRecording = 0;
      },
      /** Audio recorded while the keys are held. */
      addRecordedAudio(samples, sampleRate) {
        const loudnessThreshold = Math.max(settings.minimumLoudLevel, backgroundNoiseLevel * settings.backgroundNoiseMultiplier);
        if (measureLoudness(samples) > loudnessThreshold) loudMillisecondsInRecording += (samples.length / sampleRate) * 1000;
      },
      hasSpeech() {
        return loudMillisecondsInRecording >= settings.minimumLoudMilliseconds;
      },
      describe() {
        return { loudMilliseconds: Math.round(loudMillisecondsInRecording), backgroundNoiseLevel: Number(backgroundNoiseLevel.toFixed(4)) };
      },
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { createSpeechDetector, measureLoudness };
  else globalScope.createSpeechDetector = createSpeechDetector;
}(typeof window !== 'undefined' ? window : globalThis));
