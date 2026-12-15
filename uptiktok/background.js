const SERVER_URL = 'http://127.0.0.1:1992';
const TIKTOK_UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload?lang=en';

const PING_INTERVAL_MS = 4000;
const KEEP_ALIVE_MS = 15000;
const CHUNK_BYTE_SIZE = 1536 * 1024; // 1.5 MB per chunk (safe for sendMessage)
const FAILURE_COOLDOWN_MS = 120000;

const state = {
  serverConnected: false,
  autoUpload: true,
  isUploading: false,
  currentVideoId: null,
  statusMessage: 'Đang ping server cổng 1992...',
  lastPingAt: 0,
  pingCount: 0,
  videos: [],
  logs: []
};

const failedCooldownUntil = new Map();
let pingInFlight = false;
let pingTimer = null;
let keepAliveTimer = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function addLog(text, level = 'info') {
  const time = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  state.logs.push({ time, level, text });
  if (state.logs.length > 80) state.logs.shift();
  state.statusMessage = text;
  fetch(`${SERVER_URL}/api/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `[UpTikTok] ${text}`, level })
  }).catch(() => {});
}

async function loadSettings() {
  try {
    const res = await chrome.storage.local.get(['uptiktok_autoUpload']);
    if (typeof res.uptiktok_autoUpload === 'boolean') {
      state.autoUpload = res.uptiktok_autoUpload;
    }
  } catch {
    // ignore
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function buildHashtags(keyword, language = '') {
  const clean = String(keyword || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .trim();
  const words = clean
    .split(/\s+/)
    .map((w) => w.replace(/[^a-zA-Z0-9]/g, ''))
    .filter(Boolean);

  const tags = [];
  if (words.length > 0) {
    tags.push('#' + words.join('').toLowerCase());
  }
  for (const w of words.slice(0, 3)) {
    if (w.length >= 2) tags.push('#' + w.toLowerCase());
  }
  const isVi = String(language).toLowerCase().includes('việt');
  tags.push(isVi ? '#tintuc' : '#news');
  tags.push('#trending');
  tags.push('#fyp');

  return Array.from(new Set(tags)).join(' ');
}

function buildCaption(video, scriptData) {
  const title = String(scriptData?.title || video.title || video.keyword || '').trim();
  const hook = String(scriptData?.hook || video.hook || '').trim();
  const hashtags = buildHashtags(scriptData?.keyword || video.keyword, scriptData?.language || video.language);

  const parts = [];
  if (title) parts.push(title);
  if (hook && hook.toLowerCase() !== title.toLowerCase()) parts.push(hook);
  if (hashtags) parts.push(hashtags);

  let caption = parts.join('\n\n').trim();
  if (caption.length > 2150) {
    caption = caption.slice(0, 2147) + '...';
  }
  return caption;
}

async function getOrCreateTikTokUploadTab() {
  const existing = await chrome.tabs.query({ url: ['https://www.tiktok.com/*', 'https://studio.tiktok.com/*'] });
  const uploadTab = existing.find((t) => (t.url || '').includes('/tiktokstudio/upload') || (t.url || '').includes('/upload'));
  if (uploadTab && uploadTab.id) {
    await chrome.tabs.update(uploadTab.id, { active: true });
    await chrome.tabs.reload(uploadTab.id);
    await waitForTabComplete(uploadTab.id, 30000);
    return uploadTab.id;
  }

  const created = await chrome.tabs.create({ url: TIKTOK_UPLOAD_URL, active: true });
  await waitForTabComplete(created.id, 30000);
  return created.id;
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(done, timeoutMs);
  });
}

async function ensureContentScriptReady(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        window.confirm = () => true;
        window.alert = () => {};
        window.onbeforeunload = null;
      }
    });
  } catch {
    // ignore if page restricts MAIN world injection
  }

  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'UPTIKTOK_PING_TAB' });
    if (pong?.ok) return true;
  } catch {
    // inject manually if not yet injected
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['tiktok_uploader.js']
  });
  await sleep(400);
  return true;
}

async function fetchVideoMetadataAndBuffer(video) {
  let scriptData = null;
  if (video.scriptUrl) {
    try {
      const sRes = await fetch(video.scriptUrl);
      if (sRes.ok) {
        scriptData = await sRes.json();
      }
    } catch {
      // fallback to summary fields on video object
    }
  }

  const videoUrl = video.videoUrl || `${video.downloadUrl}?markPosted=0`;
  const vRes = await fetch(videoUrl);
  if (!vRes.ok) {
    throw new Error(`Không tải được video từ /data (${vRes.status})`);
  }
  const buffer = await vRes.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('File video.mp4 rỗng (0 bytes).');
  }

  return { scriptData, buffer };
}

async function uploadVideoToTikTok(video) {
  if (state.isUploading || !video) return;
  state.isUploading = true;
  state.currentVideoId = video.id;

  try {
    addLog(`Nhận video mới "${video.keyword}" (${video.dayFolder}), đang đọc /data...`);
    const { scriptData, buffer } = await fetchVideoMetadataAndBuffer(video);
    const caption = buildCaption(video, scriptData);
    const filename = `${video.kwFolder || 'video'}.mp4`;

    addLog(`Đang mở TikTok Studio để upload "${video.keyword}" (${(buffer.byteLength / (1024 * 1024)).toFixed(1)} MB)...`);
    const tabId = await getOrCreateTikTokUploadTab();
    await sleep(1500);
    await ensureContentScriptReady(tabId);

    const totalChunks = Math.ceil(buffer.byteLength / CHUNK_BYTE_SIZE);
    await chrome.tabs.sendMessage(tabId, {
      type: 'UPTIKTOK_INIT_UPLOAD',
      filename,
      mimeType: 'video/mp4',
      totalChunks,
      totalBytes: buffer.byteLength,
      metadata: {
        id: video.id,
        keyword: video.keyword,
        title: scriptData?.title || video.title,
        hook: scriptData?.hook || video.hook,
        language: scriptData?.language || video.language
      }
    });

    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_BYTE_SIZE;
      const end = Math.min(buffer.byteLength, start + CHUNK_BYTE_SIZE);
      const b64 = arrayBufferToBase64(buffer.slice(start, end));
      await chrome.tabs.sendMessage(tabId, {
        type: 'UPTIKTOK_FILE_CHUNK',
        index: i,
        base64: b64
      });
    }

    addLog(`Đã nạp file vào TikTok Studio, đang điền mô tả & chờ nút Đăng...`);
    await chrome.tabs.sendMessage(tabId, {
      type: 'UPTIKTOK_START_UPLOAD',
      caption
    });

    // Poll upload status cleanly in short intervals (avoids MV3 long-lived message channel drops)
    let uploadRes = null;
    const pollDeadline = Date.now() + 270000;
    let lastStep = '';
    let consecutiveMissingErrors = 0;

    while (Date.now() < pollDeadline) {
      await sleep(2000);

      let tabInfo = null;
      try {
        tabInfo = await chrome.tabs.get(tabId);
      } catch {
        uploadRes = { ok: false, error: 'Tab TikTok Studio đã bị đóng.' };
        break;
      }

      const currentUrl = tabInfo?.url || '';
      if (
        currentUrl.includes('tiktok.com') &&
        !currentUrl.includes('/upload') &&
        !currentUrl.includes('/login') &&
        (currentUrl.includes('/content') || currentUrl.includes('/manage') || currentUrl.includes('/post'))
      ) {
        uploadRes = { ok: true, tiktokUrl: currentUrl };
        break;
      }

      try {
        const statusRes = await chrome.tabs.sendMessage(tabId, { type: 'UPTIKTOK_GET_UPLOAD_STATUS' });
        consecutiveMissingErrors = 0;

        if (statusRes?.step && statusRes.step !== lastStep) {
          lastStep = statusRes.step;
          state.statusMessage = `${video.keyword}: ${lastStep}`;
        }

        if (statusRes?.status === 'done') {
          uploadRes = statusRes.result || { ok: true, tiktokUrl: statusRes.url || currentUrl };
          break;
        }
        if (statusRes?.status === 'error') {
          uploadRes = statusRes.result || { ok: false, error: statusRes.error || 'Upload thất bại.' };
          break;
        }
      } catch {
        consecutiveMissingErrors += 1;
        if (tabInfo?.status === 'loading') {
          consecutiveMissingErrors = 0;
          continue;
        }
        if (consecutiveMissingErrors >= 5) {
          uploadRes = { ok: false, error: 'Mất kết nối với tab TikTok Studio trong khi upload.' };
          break;
        }
      }
    }

    if (!uploadRes) {
      uploadRes = { ok: false, error: 'Hết thời gian chờ upload trên TikTok Studio.' };
    }

    if (!uploadRes?.ok) {
      if (uploadRes?.needLogin) {
        failedCooldownUntil.set(video.id, Date.now() + 60000);
        addLog('TikTok chưa đăng nhập! Vui lòng đăng nhập trên tab TikTok.', 'warn');
      } else {
        failedCooldownUntil.set(video.id, Date.now() + FAILURE_COOLDOWN_MS);
        addLog(`Upload thất bại (${video.keyword}): ${uploadRes?.error || 'Lỗi không xác định'}`, 'error');
      }
      return;
    }

    const markRes = await fetch(`${SERVER_URL}/api/videos/${encodeURIComponent(video.id)}/posted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'uptiktok',
        tiktokUrl: uploadRes.tiktokUrl || '',
        caption,
        uploadedAt: new Date().toISOString()
      })
    });

    if (!markRes.ok) {
      addLog(`Đã đăng TikTok nhưng lỗi cập nhật posted.json (${markRes.status})`, 'warn');
    } else {
      addLog(`Upload TikTok thành công: "${video.keyword}"!`, 'info');
    }

    failedCooldownUntil.delete(video.id);
    await pingAndPoll({ skipAutoUpload: true });
  } catch (err) {
    failedCooldownUntil.set(video.id, Date.now() + FAILURE_COOLDOWN_MS);
    addLog(`Lỗi upload "${video.keyword}": ${err?.message || String(err)}`, 'error');
  } finally {
    state.isUploading = false;
    state.currentVideoId = null;
  }
}

function pickNextVideo(videos) {
  if (!Array.isArray(videos) || videos.length === 0) return null;
  const now = Date.now();
  const eligible = videos.filter((v) => {
    const until = failedCooldownUntil.get(v.id) || 0;
    return now >= until;
  });
  if (eligible.length === 0) return null;
  // FIFO: upload oldest completed video first
  eligible.sort((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0));
  return eligible[0];
}

async function pingAndPoll({ skipAutoUpload = false } = {}) {
  if (pingInFlight) return;
  pingInFlight = true;
  try {
    const res = await fetch(`${SERVER_URL}/api/uptiktok/poll`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    state.serverConnected = true;
    state.lastPingAt = Date.now();
    state.pingCount += 1;
    state.videos = Array.isArray(data.videos) ? data.videos : [];

    if (!state.isUploading) {
      if (state.videos.length === 0) {
        state.statusMessage = `Đang chờ video mới từ /data (ping #${state.pingCount})`;
      } else {
        state.statusMessage = `Có ${state.videos.length} video chưa đăng trong /data`;
      }
    }

    if (!skipAutoUpload && state.autoUpload && !state.isUploading && state.videos.length > 0) {
      const nextVideo = pickNextVideo(state.videos);
      if (nextVideo) {
        uploadVideoToTikTok(nextVideo);
      }
    }
  } catch {
    state.serverConnected = false;
    if (!state.isUploading) {
      state.statusMessage = 'Mất kết nối server cổng 1992, đang ping lại...';
    }
  } finally {
    pingInFlight = false;
  }
}

function ensureKeepAliveLoops() {
  if (!pingTimer) {
    pingTimer = setInterval(() => {
      pingAndPoll();
    }, PING_INTERVAL_MS);
  }
  if (!keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo(() => {});
      chrome.storage.local.get(['uptiktok_autoUpload'], () => {});
    }, KEEP_ALIVE_MS);
  }
}

function registerAlarmBackup() {
  try {
    chrome.alarms.create('uptiktok_keepalive', { periodInMinutes: 0.5 });
  } catch {
    try {
      chrome.alarms.create('uptiktok_keepalive', { periodInMinutes: 1 });
    } catch {
      // ignore
    }
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === 'uptiktok_keepalive') {
    ensureKeepAliveLoops();
    pingAndPoll();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  loadSettings();
  ensureKeepAliveLoops();
  registerAlarmBackup();
  pingAndPoll();
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings();
  ensureKeepAliveLoops();
  registerAlarmBackup();
  pingAndPoll();
});

loadSettings().then(() => {
  ensureKeepAliveLoops();
  registerAlarmBackup();
  pingAndPoll();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'GET_STATE') {
    sendResponse(state);
    return true;
  }

  if (msg.type === 'SET_AUTO_UPLOAD') {
    state.autoUpload = Boolean(msg.enabled);
    chrome.storage.local.set({ uptiktok_autoUpload: state.autoUpload });
    addLog(state.autoUpload ? 'Đã bật tự động upload TikTok.' : 'Đã tắt tự động upload TikTok.');
    sendResponse({ ok: true, autoUpload: state.autoUpload });
    return true;
  }

  if (msg.type === 'REFRESH_VIDEOS') {
    pingAndPoll({ skipAutoUpload: true }).then(() => sendResponse({ ok: true, state }));
    return true;
  }

  if (msg.type === 'UPLOAD_NEXT_NOW') {
    if (state.isUploading) {
      sendResponse({ ok: false, error: 'Đang upload một video khác.' });
      return true;
    }
    const target = msg.videoId
      ? state.videos.find((v) => v.id === msg.videoId)
      : pickNextVideo(state.videos) || state.videos[0];
    if (!target) {
      sendResponse({ ok: false, error: 'Không có video chưa đăng nào trong /data.' });
      return true;
    }
    failedCooldownUntil.delete(target.id);
    uploadVideoToTikTok(target);
    sendResponse({ ok: true, videoId: target.id });
    return true;
  }

  if (msg.type === 'OPEN_TIKTOK_STUDIO') {
    chrome.tabs.create({ url: TIKTOK_UPLOAD_URL, active: true });
    sendResponse({ ok: true });
    return true;
  }

  return false;
});
