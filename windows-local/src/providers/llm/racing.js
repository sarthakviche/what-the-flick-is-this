'use strict';
const { HttpError } = require('../http');

// Gemini's first streamed step usually arrives in about 1.8 s; Groq needs about 2 s for a whole answer.
// Starting Groq at 2.5 s keeps a slow Gemini answer near 4.5 s and leaves Groq unused most of the time.
const DEFAULT_BACKUP_DELAY_MILLISECONDS = 2500;

/**
 * Free Gemini answered the same request in anything from 2 to 12 seconds in our measurements.
 * This wrapper asks the primary model (Gemini) first. If it has not produced its first step after
 * backupDelayMilliseconds, or it fails, the backup model (Groq) is asked too, and whichever answers
 * first wins. The loser's request is cancelled and its answer ignored.
 *
 * "Answers first" means: hands out its first streamed step, or returns its whole plan.
 */
class RacingLlmProvider {
  constructor({ primary, backup, backupDelayMilliseconds = DEFAULT_BACKUP_DELAY_MILLISECONDS, log = () => {} }) {
    this.primary = primary;
    this.backup = backup;
    this.backupDelayMilliseconds = backupDelayMilliseconds;
    this.log = log;
    this.isBackupDisabled = false;
  }

  generatePlan(request, { onStep = () => {} } = {}) {
    return new Promise((resolve, reject) => {
      const contenders = {
        primary: { provider: this.primary, cancelController: new AbortController(), hasStarted: false, hasFailed: false, error: null },
        backup: { provider: this.backup, cancelController: new AbortController(), hasStarted: false, hasFailed: false, error: null },
      };
      let winnerName = null;
      let isSettled = false;

      const otherName = (contenderName) => (contenderName === 'primary' ? 'backup' : 'primary');
      /** The first contender to show a result becomes the winner; the other one is cancelled. */
      const claimWin = (contenderName) => {
        if (!winnerName) {
          winnerName = contenderName;
          contenders[otherName(contenderName)].cancelController.abort();
          if (contenderName === 'backup') this.log('timing: Groq answered before Gemini, using Groq');
        }
        return winnerName === contenderName;
      };
      const settle = (settleFunction, value) => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(backupTimer);
        settleFunction(value);
      };
      const canBackupStillRun = () => Boolean(this.backup) && !this.isBackupDisabled;
      const rejectIfEveryoneFailed = () => {
        const primaryFailed = contenders.primary.hasFailed;
        const backupOutOfTheRace = contenders.backup.hasFailed || !canBackupStillRun();
        if (primaryFailed && backupOutOfTheRace) settle(reject, contenders.primary.error);
      };

      const startContender = (contenderName) => {
        const contender = contenders[contenderName];
        if (contender.hasStarted || winnerName) return;
        contender.hasStarted = true;
        contender.provider.generatePlan(request, {
          onStep: (step) => { if (claimWin(contenderName)) onStep(step); },
          cancelSignal: contender.cancelController.signal,
        }).then((plan) => {
          if (claimWin(contenderName)) settle(resolve, plan);
        }).catch((error) => {
          contender.hasFailed = true;
          contender.error = error;
          if (winnerName === contenderName) { settle(reject, error); return; } // broke after it had started answering
          if (contenderName === 'backup' && error instanceof HttpError && error.status === 404) {
            // The Groq model was renamed or retired. Stop asking it until the settings change.
            this.isBackupDisabled = true;
            this.log(`Groq backup model not found, backup turned off: ${error.message}`);
          }
          if (contenderName === 'primary' && canBackupStillRun()) startContender('backup');
          rejectIfEveryoneFailed();
        });
      };

      const backupTimer = canBackupStillRun() ? setTimeout(() => startContender('backup'), this.backupDelayMilliseconds) : null;
      startContender('primary');
    });
  }
}

module.exports = { RacingLlmProvider, DEFAULT_BACKUP_DELAY_MILLISECONDS };
