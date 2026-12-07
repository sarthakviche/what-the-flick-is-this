'use strict';
const { BrowserWindow, screen } = require('electron');
const path = require('node:path');

/** The whiteboard: a docked, always-on-top window on the right edge of the primary display. */
class BoardWindow {
  constructor({ onUserClosed }) {
    this.onUserClosed = onUserClosed;
    this.window = null;
    // Messages sent before the page finished loading wait here, in order.
    this.pendingMessages = [];
    this.isRendererReady = false;
  }

  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    const workArea = screen.getPrimaryDisplay().workArea;
    const boardWidth = Math.min(620, Math.round(workArea.width * 0.4));
    this.window = new BrowserWindow({
      x: workArea.x + workArea.width - boardWidth - 12,
      y: workArea.y + 12,
      width: boardWidth,
      height: workArea.height - 24,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#1f3b2d',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    // A full screen PowerPoint slideshow is itself a topmost window, so the default always-on-top
    // level could leave the board hidden behind the slides. 'screen-saver' sits above it.
    this.window.setAlwaysOnTop(true, 'screen-saver');
    this.window.setVisibleOnAllWorkspaces(true);
    this.isRendererReady = false;
    this.window.loadFile(path.join(__dirname, '..', 'renderer', 'whiteboard', 'whiteboard.html'));
    this.window.webContents.once('did-finish-load', () => {
      this.isRendererReady = true;
      for (const { channel, payload } of this.pendingMessages) this.window.webContents.send(channel, payload);
      this.pendingMessages = [];
    });
    this.window.on('closed', () => { this.window = null; this.isRendererReady = false; });
  }

  sendToBoard(channel, payload) {
    this.ensureWindow();
    if (this.isRendererReady) this.window.webContents.send(channel, payload);
    else this.pendingMessages.push({ channel, payload });
  }

  show() {
    this.ensureWindow();
    this.window.showInactive();
    // Another topmost window may have come up since the board was last shown.
    this.window.moveTop();
  }

  /** Loads the board page hidden at startup, so the first answer does not wait for KaTeX and Mermaid to load. */
  preload() {
    this.ensureWindow();
  }

  hide() {
    if (this.window && !this.window.isDestroyed()) this.window.hide();
  }

  toggle() {
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) this.hide();
    else this.show();
  }

  append(line) {
    this.sendToBoard('board:append', line);
  }

  /** A "hmm, reading your screen..." note that goes away when the answer arrives. */
  showThinking(questionText) {
    this.sendToBoard('board:thinking', questionText);
  }

  showError(problemText) {
    this.sendToBoard('board:error', problemText);
  }

  clear() {
    // Lines still waiting for the page are dropped; the clear itself still has to reach the page.
    this.pendingMessages = this.pendingMessages.filter(({ channel }) => channel !== 'board:append');
    this.sendToBoard('board:clear');
  }
}

module.exports = { BoardWindow };
