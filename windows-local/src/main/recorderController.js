'use strict';
const { BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

const EMPTY_RECORDING = { wavBuffer: Buffer.alloc(0), hasSpeech: false, speechDetails: {} };

/**
 * Microphone capture lives in a hidden renderer because getUserMedia only exists there.
 * start() begins recording; stop() resolves with { wavBuffer, hasSpeech, speechDetails }:
 * a 16 kHz mono WAV and whether anything was actually said.
 */
class RecorderController {
  constructor() {
    this.window = null;
    this.pendingResolve = null;
    this.shouldKeepMicReady = false;
    ipcMain.on('recorder:result', (_event, recordingResult) => {
      if (!this.pendingResolve) return;
      this.pendingResolve({
        wavBuffer: Buffer.from(recordingResult?.wavBytes || []),
        hasSpeech: recordingResult?.hasSpeech === true,
        speechDetails: recordingResult?.speechDetails || {},
      });
      this.pendingResolve = null;
    });
  }

  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return this.windowReadyPromise;
    this.window = new BrowserWindow({
      show: false,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    this.window.loadFile(path.join(__dirname, '..', 'renderer', 'recorder', 'recorder.html'));
    this.windowReadyPromise = new Promise((resolve) => this.window.webContents.once('did-finish-load', resolve));
    // A reload (or the first load) starts closed; tell the page the current mic setting.
    this.windowReadyPromise.then(() => this.window.webContents.send('recorder:keep-ready', this.shouldKeepMicReady));
    return this.windowReadyPromise;
  }

  /** true keeps the microphone open all the time, so pressing the keys records instantly. */
  async setKeepMicReady(shouldKeepMicReady) {
    this.shouldKeepMicReady = shouldKeepMicReady;
    await this.ensureWindow();
    this.window.webContents.send('recorder:keep-ready', shouldKeepMicReady);
  }

  async start() {
    await this.ensureWindow();
    this.window.webContents.send('recorder:start');
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.window || this.window.isDestroyed()) { resolve(EMPTY_RECORDING); return; }
      this.pendingResolve = resolve;
      this.window.webContents.send('recorder:stop');
      setTimeout(() => { if (this.pendingResolve === resolve) { this.pendingResolve = null; resolve(EMPTY_RECORDING); } }, 5000);
    });
  }
}

module.exports = { RecorderController };
