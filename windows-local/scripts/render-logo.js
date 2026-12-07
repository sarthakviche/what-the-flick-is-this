'use strict';
// Renders assets/logo.svg into assets/icon.png and a multi-size assets/icon.ico.
// Run with Electron so the SVG filters render exactly as Chromium draws them:
//   node_modules\electron\dist\electron.exe scripts\render-logo.js
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const ASSETS_FOLDER = path.join(__dirname, '..', 'assets');
const LOGO_SVG_PATH = path.join(ASSETS_FOLDER, 'logo.svg');
const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * Draws the SVG at one size in the hidden transparent window and returns PNG bytes.
 * One window is reused for every size, because loading a page right after destroying a window fails in Electron.
 */
async function renderLogoAtSize(renderWindow, pixelSize) {
  renderWindow.setContentSize(Math.max(pixelSize, 64), Math.max(pixelSize, 64));
  // Electron refuses large data: URLs, so the page is a temporary file that points at the SVG.
  const pageHtml = `<html><body style="margin:0;background:transparent;overflow:hidden">
    <img src="${pathToFileURL(LOGO_SVG_PATH).href}" width="${pixelSize}" height="${pixelSize}" style="display:block"></body></html>`;
  const temporaryPagePath = path.join(app.getPath('temp'), `flick-logo-${pixelSize}.html`);
  fs.writeFileSync(temporaryPagePath, pageHtml);
  await renderWindow.loadFile(temporaryPagePath);
  fs.rmSync(temporaryPagePath, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const capturedImage = await renderWindow.webContents.capturePage({ x: 0, y: 0, width: pixelSize, height: pixelSize });
  return capturedImage.resize({ width: pixelSize, height: pixelSize, quality: 'best' }).toPNG();
}

/** An .ico file may hold PNG images directly: a 6 byte header, a 16 byte entry per image, then the PNGs. */
function buildIcoFromPngs(pngImagesBySize) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngImagesBySize.length, 4);
  let imageDataOffset = 6 + 16 * pngImagesBySize.length;
  const directoryEntries = pngImagesBySize.map(({ pixelSize, pngBytes }) => {
    const directoryEntry = Buffer.alloc(16);
    directoryEntry.writeUInt8(pixelSize >= 256 ? 0 : pixelSize, 0);
    directoryEntry.writeUInt8(pixelSize >= 256 ? 0 : pixelSize, 1);
    directoryEntry.writeUInt16LE(1, 4);
    directoryEntry.writeUInt16LE(32, 6);
    directoryEntry.writeUInt32LE(pngBytes.length, 8);
    directoryEntry.writeUInt32LE(imageDataOffset, 12);
    imageDataOffset += pngBytes.length;
    return directoryEntry;
  });
  return Buffer.concat([header, ...directoryEntries, ...pngImagesBySize.map(({ pngBytes }) => pngBytes)]);
}

app.whenReady().then(async () => {
  const renderWindow = new BrowserWindow({ width: 256, height: 256, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  const pngImagesBySize = [];
  for (const pixelSize of ICON_SIZES) pngImagesBySize.push({ pixelSize, pngBytes: await renderLogoAtSize(renderWindow, pixelSize) });
  fs.writeFileSync(path.join(ASSETS_FOLDER, 'icon.png'), pngImagesBySize.find(({ pixelSize }) => pixelSize === 256).pngBytes);
  fs.writeFileSync(path.join(ASSETS_FOLDER, 'icon.ico'), buildIcoFromPngs(pngImagesBySize));
  console.log(`Wrote icon.png and icon.ico (${ICON_SIZES.join(', ')} px)`);
  app.quit();
});
