const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { ExtensionServer, getDefaultDateFolder } = require('./extensionServer');
const { renderVideoFromKeywordDir, findFfmpegExecutable, ensureFfmpegExecutable } = require('./videoRenderer');

let mainWindow = null;
let subtitleWindow = null;
let extensionServer = null;

async function ensureSubtitleWindow() {
  if (subtitleWindow && !subtitleWindow.isDestroyed()) return subtitleWindow;
  subtitleWindow = new BrowserWindow({
    show: false,
    width: 1080,
    height: 420,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  await subtitleWindow.loadURL('data:text/html;charset=utf-8,<html><body style="margin:0;background:transparent;"></body></html>');
  return subtitleWindow;
}

async function renderSubtitlePng(text, outPngPath, width = 1080) {
  const win = await ensureSubtitleWindow();
  const dataUrl = await win.webContents.executeJavaScript(`
    (() => {
      const w = ${Number(width) || 1080};
      const h = 420;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, w, h);

      const fontSize = Math.round(w * 0.042);
      ctx.font = '700 ' + fontSize + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const maxWidth = w - 120;
      const words = ${JSON.stringify(String(text || ''))}.split(/\\s+/);
      const lines = [];
      let current = '';
      for (const word of words) {
        const test = current ? current + ' ' + word : word;
        if (ctx.measureText(test).width > maxWidth && current) {
          lines.push(current);
          current = word;
        } else {
          current = test;
        }
      }
      if (current) lines.push(current);

      const lineHeight = Math.round(fontSize * 1.35);
      const boxHeight = lines.length * lineHeight + 44;
      const boxY = h - boxHeight - 90;

      // Dark translucent pill background
      ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
      const boxW = Math.min(w - 72, Math.max(...lines.map(l => ctx.measureText(l).width)) + 64);
      const boxX = (w - boxW) / 2;
      const r = 20;
      ctx.beginPath();
      ctx.moveTo(boxX + r, boxY);
      ctx.lineTo(boxX + boxW - r, boxY);
      ctx.quadraticCurveTo(boxX + boxW, boxY, boxX + boxW, boxY + r);
      ctx.lineTo(boxX + boxW, boxY + boxHeight - r);
      ctx.quadraticCurveTo(boxX + boxW, boxY + boxHeight, boxX + boxW - r, boxY + boxHeight);
      ctx.lineTo(boxX + r, boxY + boxHeight);
      ctx.quadraticCurveTo(boxX, boxY + boxHeight, boxX, boxY + boxHeight - r);
      ctx.lineTo(boxX, boxY + r);
      ctx.quadraticCurveTo(boxX, boxY, boxX + r, boxY);
      ctx.closePath();
      ctx.fill();

      // Crisp white text with dark outline
      const startY = boxY + 22 + lineHeight / 2;
      for (let i = 0; i < lines.length; i++) {
        const y = startY + i * lineHeight;
        ctx.lineWidth = 6;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
        ctx.strokeText(lines[i], w / 2, y);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(lines[i], w / 2, y);
      }

      return canvas.toDataURL('image/png');
    })()
  `);

  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
    throw new Error('Subtitle canvas did not return a valid PNG data URL');
  }
  const base64 = dataUrl.slice('data:image/png;base64,'.length);
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('Subtitle PNG buffer is invalid');
  }
  fs.writeFileSync(outPngPath, buf);
}

function sendEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function logMessage(text, level = 'info') {
  sendEvent('scraper:log', {
    time: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
    level,
    text
  });
}

function createWindow() {
  const dockIconPath = path.join(__dirname, '../assets/icon-dock.png');
  const iconPath = fs.existsSync(dockIconPath)
    ? dockIconPath
    : path.join(__dirname, '../assets/icon.png');
  if (process.platform === 'darwin' && app.dock && fs.existsSync(iconPath)) {
    app.dock.setIcon(iconPath);
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 960,
    minHeight: 680,
    icon: iconPath,
    backgroundColor: '#020617',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  if (process.env.VITE_DEV_SERVER_URL || !app.isPackaged) {
    const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
    mainWindow.loadURL(devUrl).catch(() => {
      mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
    });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

app.whenReady().then(() => {
  extensionServer = new ExtensionServer({
    onLog: (text, level) => logMessage(text, level),
    onProgress: (p) => sendEvent('scraper:progress', p),
    onTrendsList: (data) => sendEvent('trends:listLoaded', data),
    onItemDone: (res) => sendEvent('scraper:itemDone', res),
    onExtensionStatus: (connected) => sendEvent('extension:status', { connected }),
    renderSubtitlePng
  });
  extensionServer.start();

  createWindow();

  ensureFfmpegExecutable({
    onLog: (text, level) => logMessage(text, level)
  })
    .then((ffmpegPath) => {
      if (ffmpegPath && extensionServer && !extensionServer.config.ffmpegPath) {
        extensionServer.updateConfig({ ffmpegPath });
      }
    })
    .catch((err) => {
      logMessage(`Không thể tự tải FFmpeg: ${err.message}`, 'error');
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  extensionServer?.stop();
  if (subtitleWindow && !subtitleWindow.isDestroyed()) {
    subtitleWindow.destroy();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handlers
ipcMain.handle('app:getDefaults', () => {
  return {
    trendsUrl: 'https://trends.google.com.vn/trending?geo=US',
    baseDataDir: process.cwd(),
    dateFolder: getDefaultDateFolder(),
    maxArticles: 5,
    maxImages: 40,
    maxKeywords: 10,
    maxStockVideos: 10,
    keywordDedupDays: 3,
    geminiApiKey: '',
    geminiModel: 'gemini-3.5-flash-lite',
    voiceMode: 'kokoro',
    geminiTtsModel: 'gemini-3.8-flash-tts',
    geminiTtsStyle: 'Bản tin thời sự chuyên nghiệp, rõ ràng, truyền cảm',
    geminiTtsVoices: ['Kore', 'Puck', 'Charon', 'Zephyr', 'Aoede'],
    videoLanguage: 'Tiếng Việt',
    ffmpegPath: findFfmpegExecutable(''),
    videoWidth: 1080,
    videoHeight: 1920,
    scenePauseSec: 0.5,
    actionDelaySec: 1,
    bgMusicVolumePercent: 6,
    apiPort: extensionServer?.port || 1992,
    lanIps: extensionServer?.getLanIps?.() || []
  };
});

ipcMain.handle('videos:list', (_event, status = 'all') => {
  const lanIps = extensionServer?.getLanIps?.() || [];
  const host = `${lanIps[0] || '127.0.0.1'}:${extensionServer?.port || 1992}`;
  return extensionServer?.listVideos?.(host, status) || [];
});

ipcMain.handle('video:render', async (_event, { keywordDir, config }) => {
  try {
    let audioPath = '';
    for (const ext of ['.wav', '.mp3', '.m4a', '.ogg', '.webm']) {
      const candidate = path.join(keywordDir, `audio${ext}`);
      if (fs.existsSync(candidate)) {
        audioPath = candidate;
        break;
      }
    }

    const videoPath = await renderVideoFromKeywordDir({
      keywordDir,
      ffmpegPath: config?.ffmpegPath,
      width: Number(config?.videoWidth) || 1080,
      height: Number(config?.videoHeight) || 1920,
      audioPath,
      bgMusicVolume: Math.max(0, Math.min(1, (Number(config?.bgMusicVolumePercent ?? 6)) / 100)),
      scenePauseSec: Number(config?.scenePauseSec ?? 0.5),
      renderSubtitlePng,
      onLog: (text, level) => logMessage(text, level)
    });
    return { ok: true, videoPath };
  } catch (err) {
    logMessage(`Lỗi tạo video: ${err.message}`, 'error');
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('app:openFolder', async (_event, folderPath) => {
  if (folderPath) {
    await shell.openPath(folderPath);
  }
  return { ok: true };
});

// Extension Bridge IPC Handlers
ipcMain.handle('extension:getStatus', () => {
  return {
    connected: Boolean(extensionServer?.isConnected),
    extensionPath: path.join(__dirname, '../extension')
  };
});

ipcMain.handle('extension:updateConfig', (_event, config) => {
  extensionServer?.updateConfig(config);
  return { ok: true };
});

ipcMain.handle('extension:runAuto', (_event, config) => {
  if (!extensionServer?.isConnected) {
    return {
      ok: false,
      error: 'Extension chưa kết nối. Hãy cài thư mục /extension vào Chrome (chrome://extensions).'
    };
  }
  extensionServer.updateConfig(config);
  extensionServer.queueCommand('START_AUTO');
  logMessage('Đã gửi lệnh chạy tự động tới Chrome Extension...', 'info');
  return { ok: true };
});

ipcMain.handle('extension:runSelected', (_event, { items, config }) => {
  if (!extensionServer?.isConnected) {
    return { ok: false, error: 'Extension chưa kết nối.' };
  }
  extensionServer.updateConfig(config);
  extensionServer.queueCommand('START_SELECTED', items);
  logMessage(`Đã gửi lệnh cào ${items.length} từ khóa tới Chrome Extension...`, 'info');
  return { ok: true };
});

ipcMain.handle('extension:stop', () => {
  extensionServer?.queueCommand('STOP');
  logMessage('Đã gửi lệnh dừng tới Chrome Extension...', 'warn');
  return { ok: true };
});

ipcMain.handle('tts:previewGemini', async (_event, payload) => {
  try {
    if (!extensionServer) {
      return { ok: false, error: 'Server chưa sẵn sàng.' };
    }
    const res = await extensionServer.generateGeminiTtsAudio(payload || {});
    return { ok: true, audioDataUrl: res.audioDataUrl, durationSec: res.durationSec };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
