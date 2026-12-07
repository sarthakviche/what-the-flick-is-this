'use strict';
const { markToShape, shapeAnchor, pickDisplayForScreenNumber, markToCropRectangle } = require('./coords');

const BOARD_LINE_REVEAL_DELAY_MILLISECONDS = 450;

/**
 * Orchestrates one question: capture, ask the model, then play the steps in order
 * (draw mark, write board lines, speak). All side effects are injected so this file has
 * no Electron imports and is unit tested with fakes.
 *
 * Steps are played as they arrive. A streaming model hands each step to onStep while it is still
 * writing the rest, so step 1 is spoken long before the whole answer exists.
 *
 * Injected collaborators:
 *   llm.generatePlan(request, { onStep }) -> plan
 *       Streaming providers call onStep(step) for each finished step; the returned plan then
 *       holds those same steps. Other providers just return the plan.
 *   tts.speak(text) / tts.stop() / optional tts.prepare(text)
 *   captureScreens() -> [{label, mimeType, base64, width, height, displayId, displaySize}]
 *   overlay.addShape(displayId, shape, anchor) / overlay.clearAll()
 *   board.clear() / board.show() / board.append(line) / optional board.showThinking(text), board.showError(text)
 *   reportStatus(stateName, detail)
 *   cropScreenshot(screenshot, cropRectangle) -> image data URL (only needed in 'card' mode)
 *   log(message) optional, used for timing lines
 *
 * annotationMode:
 *   'card'    (default) a step's mark becomes a zoomed snapshot of that part of the screen on the
 *             whiteboard. Nothing is drawn over the real screen, so loose coordinates from free
 *             models never look broken.
 *   'overlay' marks are drawn on the transparent overlay over the real screen.
 */
class CompanionSession {
  constructor({ llm, tts, captureScreens, overlay, board, reportStatus, systemPrompt, cropScreenshot = null, annotationMode = 'card', maxHistoryTurns = 12, log = () => {} }) {
    this.llm = llm;
    this.tts = tts;
    this.captureScreens = captureScreens;
    this.overlay = overlay;
    this.board = board;
    this.reportStatus = reportStatus;
    this.systemPrompt = systemPrompt;
    this.cropScreenshot = cropScreenshot;
    this.annotationMode = annotationMode;
    this.maxHistoryTurns = maxHistoryTurns;
    this.log = log;
    this.conversationHistory = [];
    this.currentRunNumber = 0;
    this.currentStepPlayback = null;
    // Board writes go through one ordered queue so a short spoken step can never let its
    // lines overtake the unfinished lines of the previous step.
    this.boardQueue = [];
    this.isDrainingBoardQueue = false;
    // Each pending reveal pause keeps its timer and its resolve function. Cancelling must resolve
    // the pause, not only clear the timer: a pause that never resolves leaves drainBoardQueue
    // stuck forever, and then no later answer can reach the whiteboard.
    this.pendingRevealPauses = new Set();
  }

  /** Stops speech and board reveals of the current answer. Marks stay until clearMarks. */
  cancelCurrentAnswer() {
    this.currentRunNumber += 1;
    this.tts.stop();
    for (const pendingRevealPause of this.pendingRevealPauses) {
      clearTimeout(pendingRevealPause.timer);
      pendingRevealPause.resolve();
    }
    this.pendingRevealPauses.clear();
    this.boardQueue = [];
    // Same reason as above: the playback loop may be waiting for a next step that will never come.
    this.currentStepPlayback?.finish();
    this.currentStepPlayback = null;
  }

  clearMarks() {
    this.overlay.clearAll();
  }

  /**
   * options.screenshotsPromise: screenshots taken earlier (when the push to talk key went down),
   * so the answer does not wait for a capture after the user stops talking.
   */
  async ask(userText, { screenshotsPromise = null } = {}) {
    const trimmedQuestion = String(userText || '').trim();
    if (!trimmedQuestion) {
      this.reportStatus('idle', 'I did not catch that.');
      return null;
    }
    this.cancelCurrentAnswer();
    const runNumber = this.currentRunNumber;
    const questionStartTime = Date.now();
    const millisecondsSinceQuestion = () => Date.now() - questionStartTime;
    // New question means old marks are stale. The user can also dismiss them manually.
    this.overlay.clearAll();
    this.reportStatus('thinking', trimmedQuestion);
    // The board comes up straight away, so there is something to look at while the model works.
    if (this.annotationMode === 'card') {
      this.board.show();
      this.board.showThinking?.(trimmedQuestion);
    }

    let stepPlayback = null;
    try {
      const earlierScreenshots = screenshotsPromise ? await screenshotsPromise : null;
      const screenshots = earlierScreenshots || await this.captureScreens();
      this.log(`timing: screenshot ready after ${millisecondsSinceQuestion()} ms${earlierScreenshots ? ' (taken at key press)' : ''}`);
      if (runNumber !== this.currentRunNumber) return null;

      stepPlayback = this.startStepPlayback(screenshots, runNumber, millisecondsSinceQuestion);
      let plan;
      try {
        plan = await this.llm.generatePlan(
          { systemPrompt: this.systemPrompt, history: this.conversationHistory, userText: trimmedQuestion, screenshots },
          { onStep: (step) => stepPlayback.add(step) },
        );
      } catch (error) {
        // The stream broke after some steps were already playing: keep what the user is hearing.
        if (stepPlayback.addedStepCount === 0) throw error;
        this.reportStatus('warning', `The rest of the answer did not arrive: ${error.message}`);
        plan = { mode: 'answer', steps: stepPlayback.addedSteps };
      }
      if (runNumber !== this.currentRunNumber) return plan;

      // Providers that do not stream hand over all steps here.
      for (const step of plan.steps.slice(stepPlayback.addedStepCount)) stepPlayback.add(step);
      stepPlayback.finish();
      this.rememberTurn(trimmedQuestion, plan);
      if (plan.steps.length === 0) {
        this.reportStatus('idle', 'The model returned nothing to say.');
        this.board.showError?.('the model came back empty. try asking again?');
        return plan;
      }
      await stepPlayback.whenDone;
      this.log(`timing: answer finished after ${millisecondsSinceQuestion()} ms`);
      if (runNumber === this.currentRunNumber) this.reportStatus('idle', '');
      return plan;
    } catch (error) {
      if (runNumber === this.currentRunNumber) {
        this.reportStatus('error', error.message);
        if (this.annotationMode === 'card') this.board.showError?.(error.message);
      }
      return null;
    } finally {
      stepPlayback?.finish();
    }
  }

  rememberTurn(userText, plan) {
    const assistantText = plan.steps.map((step) => step.say).filter(Boolean).join(' ');
    this.conversationHistory.push({ role: 'user', text: userText }, { role: 'assistant', text: assistantText });
    const maximumEntries = this.maxHistoryTurns * 2;
    if (this.conversationHistory.length > maximumEntries) {
      this.conversationHistory.splice(0, this.conversationHistory.length - maximumEntries);
    }
  }

  /**
   * A queue of steps that plays them one after another as they are added.
   * add(step) queues a step (and starts generating its speech early), finish() says no more steps
   * will come, whenDone resolves when the last queued step has been played (or the run was cancelled).
   */
  startStepPlayback(screenshots, runNumber, millisecondsSinceQuestion) {
    const waitingSteps = [];
    const addedSteps = [];
    let hasFinished = false;
    let wakePlaybackLoop = null;
    const wakeUp = () => { const wake = wakePlaybackLoop; wakePlaybackLoop = null; wake?.(); };

    const stepPlayback = {
      addedSteps,
      get addedStepCount() { return addedSteps.length; },
      add: (step) => {
        if (hasFinished || runNumber !== this.currentRunNumber) return;
        addedSteps.push(step);
        if (addedSteps.length === 1) this.log(`timing: first step arrived after ${millisecondsSinceQuestion()} ms`);
        // Voices that can generate ahead (Kokoro) start on this step now, so it plays without a gap.
        if (step.say) this.tts.prepare?.(step.say);
        waitingSteps.push(step);
        wakeUp();
      },
      finish: () => { hasFinished = true; wakeUp(); },
      whenDone: null,
    };

    stepPlayback.whenDone = (async () => {
      let isFirstStep = true;
      for (;;) {
        if (runNumber !== this.currentRunNumber) return;
        if (waitingSteps.length === 0) {
          if (hasFinished) return;
          await new Promise((resolve) => { wakePlaybackLoop = resolve; });
          continue;
        }
        const step = waitingSteps.shift();
        if (isFirstStep) {
          isFirstStep = false;
          this.log(`timing: first step starts playing after ${millisecondsSinceQuestion()} ms`);
        }
        await this.playStep(step, screenshots, runNumber);
      }
    })();
    this.currentStepPlayback = stepPlayback;
    return stepPlayback;
  }

  async playStep(step, screenshots, runNumber) {
    this.reportStatus('speaking', step.say);
    if (step.clearBoard) this.boardQueue.push({ isClear: true });
    if (step.mark && this.annotationMode === 'card') this.queueSnapshot(step, screenshots);
    else if (step.mark) this.drawMark(step, screenshots);
    if (step.board.length > 0) {
      this.board.show();
      for (const line of step.board) this.boardQueue.push({ line });
    }
    if (this.boardQueue.length > 0) this.drainBoardQueue(runNumber);
    if (step.say) {
      try {
        await this.tts.speak(step.say);
      } catch (error) {
        // A broken voice must not block the visual answer. Report and keep going.
        this.reportStatus('warning', `Speech failed: ${error.message}`);
      }
    }
  }

  /** Card mode: crop the part of the screenshot the step talks about and put it on the board. */
  queueSnapshot(step, screenshots) {
    if (!this.cropScreenshot) return;
    const screenshot = pickDisplayForScreenNumber(step.screen, screenshots);
    if (!screenshot) return;
    const cropRectangle = markToCropRectangle(step.mark, screenshot.width, screenshot.height);
    if (!cropRectangle) return;
    try {
      const imageDataUrl = this.cropScreenshot(screenshot, cropRectangle);
      if (imageDataUrl) this.boardQueue.push({ line: { kind: 'snapshot', content: imageDataUrl, caption: step.mark.label || '' } });
    } catch (error) {
      this.reportStatus('warning', `Could not make the snapshot: ${error.message}`);
    }
  }

  drawMark(step, screenshots) {
    const targetDisplay = pickDisplayForScreenNumber(step.screen, screenshots);
    if (!targetDisplay) return;
    const shape = markToShape(step.mark, targetDisplay.displaySize);
    if (shape) this.overlay.addShape(targetDisplay.displayId, shape, shapeAnchor(shape));
  }

  /** Writes queued board items one by one so the board fills in while the answer is spoken. */
  async drainBoardQueue(runNumber) {
    if (this.isDrainingBoardQueue) return;
    this.isDrainingBoardQueue = true;
    try {
      while (this.boardQueue.length > 0 && runNumber === this.currentRunNumber) {
        const queuedItem = this.boardQueue.shift();
        if (queuedItem.isClear) this.board.clear();
        else this.board.append(queuedItem.line);
        if (this.boardQueue.length === 0) break;
        await new Promise((resolve) => {
          const pendingRevealPause = { timer: null, resolve };
          pendingRevealPause.timer = setTimeout(() => { this.pendingRevealPauses.delete(pendingRevealPause); resolve(); }, BOARD_LINE_REVEAL_DELAY_MILLISECONDS);
          this.pendingRevealPauses.add(pendingRevealPause);
        });
      }
    } finally {
      this.isDrainingBoardQueue = false;
      // A new answer may have queued items while we were stopping.
      if (this.boardQueue.length > 0 && runNumber !== this.currentRunNumber) this.drainBoardQueue(this.currentRunNumber);
    }
  }
}

module.exports = { CompanionSession };
