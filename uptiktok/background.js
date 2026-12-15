const SERVER_URL = 'http://127.0.0.1:1992';
const TIKTOK_UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload?lang=en';

const PING_INTERVAL_MS = 4000;
const KEEP_ALIVE_MS = 15000;
const CHUNK_BYTE_SIZE = 1536 * 1024; // 1.5 MB per chunk (safe for sendMessage)
const FAILURE_COOLDOWN_MS = 120000;

const state = {
  serverConnected: false,
  autoUpload: true,
  maxUploadsPerDay: 10,
  todayUploadCount: 0,
  timezone: 'Asia/Ho_Chi_Minh',
  uploadWindowEnabled: true,
  uploadWindowStart: '00:00',
  uploadWindowEnd: '23:59',
  minIntervalMinutes: 0,
  lastUploadAt: 0,
  reportEnabled: true,
  telegramToken: '',
  telegramRoomId: '',
  isUploading: false,
  currentVideoId: null,
  statusMessage: 'Đang ping server cổng 1992...',
  lastPingAt: 0,
  pingCount: 0,
  videos: [],
  logs: []
};

let dailyStats = {
  date: '',
  count: 0
};

function getSafeTimezone(tz) {
  const candidate = String(tz || '').trim() || 'Asia/Ho_Chi_Minh';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'Asia/Ho_Chi_Minh';
  }
}

function getTimeInfoInTimezone(tz = state.timezone) {
  const safeTz = getSafeTimezone(tz);
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(now);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour === '24' ? '0' : map.hour) || 0;
  const minute = Number(map.minute) || 0;
  const second = Number(map.second) || 0;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');

  return {
    timezone: safeTz,
    dateKey: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${hh}:${mm}:${ss}`,
    minutesOfDay: hour * 60 + minute
  };
}

function parseTimeToMinutes(hhmm, fallback = 0) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Math.min(23, Math.max(0, Number(m[1])));
  const min = Math.min(59, Math.max(0, Number(m[2])));
  return h * 60 + min;
}

function isWithinUploadWindow() {
  if (!state.uploadWindowEnabled) return true;
  const info = getTimeInfoInTimezone(state.timezone);
  const startMin = parseTimeToMinutes(state.uploadWindowStart, 0);
  const endMin = parseTimeToMinutes(state.uploadWindowEnd, 23 * 60 + 59);
  const cur = info.minutesOfDay;
  if (startMin <= endMin) {
    return cur >= startMin && cur <= endMin;
  }
  // Overnight window (e.g. 22:00 -> 06:00)
  return cur >= startMin || cur <= endMin;
}

function getMinIntervalRemainingMs() {
  const minMins = Number(state.minIntervalMinutes) || 0;
  if (minMins <= 0 || !state.lastUploadAt) return 0;
  const requiredMs = minMins * 60 * 1000;
  return Math.max(0, requiredMs - (Date.now() - state.lastUploadAt));
}

function formatRemainingMs(ms) {
  const totalSec = Math.ceil(Math.max(0, ms) / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function getLocalDateKey() {
  return getTimeInfoInTimezone(state.timezone).dateKey;
}

function syncDailyStatsDate() {
  const today = getLocalDateKey();
  if (dailyStats.date !== today) {
    dailyStats = { date: today, count: 0 };
  }
  state.todayUploadCount = dailyStats.count;
}

function isDailyLimitReached() {
  syncDailyStatsDate();
  return state.maxUploadsPerDay > 0 && dailyStats.count >= state.maxUploadsPerDay;
}

function incrementTodayUploadCount() {
  syncDailyStatsDate();
  dailyStats.count += 1;
  state.todayUploadCount = dailyStats.count;
  chrome.storage.local.set({ uptiktok_dailyStats: dailyStats }).catch?.(() => {});
}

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
    const res = await chrome.storage.local.get([
      'uptiktok_autoUpload',
      'uptiktok_maxUploadsPerDay',
      'uptiktok_dailyStats',
      'uptiktok_timezone',
      'uptiktok_uploadWindowEnabled',
      'uptiktok_uploadWindowStart',
      'uptiktok_uploadWindowEnd',
      'uptiktok_minIntervalMinutes',
      'uptiktok_lastUploadAt',
      'uptiktok_reportEnabled',
      'uptiktok_telegramToken',
      'uptiktok_telegramRoomId'
    ]);
    if (typeof res.uptiktok_autoUpload === 'boolean') {
      state.autoUpload = res.uptiktok_autoUpload;
    }
    if (typeof res.uptiktok_maxUploadsPerDay === 'number' && !Number.isNaN(res.uptiktok_maxUploadsPerDay)) {
      state.maxUploadsPerDay = Math.max(0, Math.floor(res.uptiktok_maxUploadsPerDay));
    }
    if (typeof res.uptiktok_timezone === 'string' && res.uptiktok_timezone.trim()) {
      state.timezone = getSafeTimezone(res.uptiktok_timezone);
    }
    if (typeof res.uptiktok_uploadWindowEnabled === 'boolean') {
      state.uploadWindowEnabled = res.uptiktok_uploadWindowEnabled;
    }
    if (typeof res.uptiktok_uploadWindowStart === 'string' && /^\d{1,2}:\d{2}$/.test(res.uptiktok_uploadWindowStart)) {
      state.uploadWindowStart = res.uptiktok_uploadWindowStart;
    }
    if (typeof res.uptiktok_uploadWindowEnd === 'string' && /^\d{1,2}:\d{2}$/.test(res.uptiktok_uploadWindowEnd)) {
      state.uploadWindowEnd = res.uptiktok_uploadWindowEnd;
    }
    if (typeof res.uptiktok_minIntervalMinutes === 'number' && !Number.isNaN(res.uptiktok_minIntervalMinutes)) {
      state.minIntervalMinutes = Math.max(0, Math.floor(res.uptiktok_minIntervalMinutes));
    }
    if (typeof res.uptiktok_lastUploadAt === 'number' && !Number.isNaN(res.uptiktok_lastUploadAt)) {
      state.lastUploadAt = res.uptiktok_lastUploadAt;
    }
    if (res.uptiktok_dailyStats && typeof res.uptiktok_dailyStats === 'object') {
      dailyStats = {
        date: String(res.uptiktok_dailyStats.date || ''),
        count: Number(res.uptiktok_dailyStats.count) || 0
      };
    }
    syncDailyStatsDate();
    if (typeof res.uptiktok_reportEnabled === 'boolean') {
      state.reportEnabled = res.uptiktok_reportEnabled;
    }
    if (typeof res.uptiktok_telegramToken === 'string') {
      state.telegramToken = res.uptiktok_telegramToken;
    }
    if (typeof res.uptiktok_telegramRoomId === 'string') {
      state.telegramRoomId = res.uptiktok_telegramRoomId;
    }
  } catch {
    // ignore
  }
}

async function sendTelegramMessage(text, { token = state.telegramToken, roomId = state.telegramRoomId } = {}) {
  const cleanToken = String(token || '').trim();
  const cleanRoomId = String(roomId || '').trim();
  if (!cleanToken || !cleanRoomId) {
    return { ok: false, error: 'Chưa cấu hình Token hoặc Room ID.' };
  }

  const url = `https://api.telegram.org/bot${encodeURIComponent(cleanToken)}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: cleanRoomId,
      text,
      disable_web_page_preview: true
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    throw new Error(data?.description || `Telegram HTTP ${res.status}`);
  }
  return { ok: true };
}

async function sendUploadReport({ video, caption = '', tiktokUrl = '', ok = true, error = '' }) {
  if (!state.reportEnabled) return;
  if (!String(state.telegramToken || '').trim() || !String(state.telegramRoomId || '').trim()) {
    return;
  }

  const timeStr = new Date().toLocaleString('vi-VN', { hour12: false });
  const lines = [
    ok ? '✅ ĐÃ ĐĂNG TIKTOK THÀNH CÔNG' : '❌ UPLOAD TIKTOK THẤT BẠI',
    `• Từ khóa: ${video?.keyword || video?.kwFolder || ''}`,
    `• Thư mục: ${video?.dayFolder || ''}/${video?.kwFolder || ''}`,
    video?.language ? `• Ngôn ngữ: ${video.language}` : '',
    `• Thời gian: ${timeStr}`,
    tiktokUrl ? `• Link: ${tiktokUrl}` : '',
    caption ? `• Title:\n${caption.slice(0, 600)}` : '',
    !ok && error ? `• Lỗi: ${error}` : ''
  ].filter(Boolean);

  try {
    await sendTelegramMessage(lines.join('\n'));
    addLog(`Đã gửi báo cáo Telegram cho "${video?.keyword || video?.id}".`, 'info');
  } catch (err) {
    addLog(`Lỗi gửi báo cáo Telegram: ${err?.message || String(err)}`, 'warn');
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

function buildHashtags(keyword, language = '', maxTags = 4) {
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
  const isVi = String(language).toLowerCase().includes('việt');
  tags.push(isVi ? '#tintuc' : '#news');
  tags.push('#trending');
  tags.push('#fyp');

  return Array.from(new Set(tags)).slice(0, maxTags);
}

function buildCaption(video, scriptData) {
  const title = String(scriptData?.title || video.title || video.keyword || '').trim();

  const existingTags = title.match(/#[a-zA-Z0-9_\u00C0-\u024F\u1E00-\u1EFF]+/g) || [];
  const uniqueExisting = Array.from(new Set(existingTags.map((t) => t.toLowerCase())));

  let extraTags = [];
  if (uniqueExisting.length < 2) {
    const candidates = buildHashtags(scriptData?.keyword || video.keyword, scriptData?.language || video.language, 4);
    for (const tag of candidates) {
      if (uniqueExisting.length + extraTags.length >= 4) break;
      if (!uniqueExisting.includes(tag.toLowerCase())) {
        extraTags.push(tag);
      }
    }
  }

  // If title already has > 5 hashtags, trim excess hashtags from the end of title
  let cleanTitle = title;
  if (existingTags.length > 5) {
    let seen = 0;
    cleanTitle = cleanTitle.replace(/#[a-zA-Z0-9_\u00C0-\u024F\u1E00-\u1EFF]+/g, (m) => {
      seen += 1;
      return seen <= 5 ? m : '';
    }).replace(/\s{2,}/g, ' ').trim();
  }

  const parts = [];
  if (cleanTitle) parts.push(cleanTitle);
  if (extraTags.length > 0) parts.push(extraTags.join(' '));

  let caption = parts.join('\n\n').trim();
  if (caption.length > 2150) {
    caption = caption.slice(0, 2147) + '...';
  }
  return caption;
}

async function getOrCreateTikTokUploadTab() {
  const existing = await chrome.tabs.query({
    url: ['https://www.tiktok.com/*', 'https://tiktok.com/*', 'https://studio.tiktok.com/*']
  });

  const targetTab =
    existing.find((t) => (t.url || '').includes('/tiktokstudio/upload') || (t.url || '').includes('/upload')) ||
    existing.find((t) => (t.url || '').includes('tiktokstudio')) ||
    existing[0];

  if (targetTab && targetTab.id) {
    const waitPromise = waitForTabComplete(targetTab.id, 30000);
    if ((targetTab.url || '').startsWith(TIKTOK_UPLOAD_URL)) {
      await chrome.tabs.update(targetTab.id, { active: true });
      await chrome.tabs.reload(targetTab.id);
    } else {
      await chrome.tabs.update(targetTab.id, { url: TIKTOK_UPLOAD_URL, active: true });
    }
    await waitPromise;
    return targetTab.id;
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
      await sendUploadReport({
        video,
        caption,
        ok: false,
        error: uploadRes?.error || 'Lỗi không xác định'
      });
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

    incrementTodayUploadCount();
    state.lastUploadAt = Date.now();
    chrome.storage.local.set({ uptiktok_lastUploadAt: state.lastUploadAt }).catch?.(() => {});

    await sendUploadReport({
      video,
      caption,
      tiktokUrl: uploadRes.tiktokUrl || '',
      ok: true
    });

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

    syncDailyStatsDate();
    const inWindow = isWithinUploadWindow();
    const intervalRemainingMs = getMinIntervalRemainingMs();

    if (!state.isUploading) {
      if (isDailyLimitReached()) {
        state.statusMessage = `Đã đạt giới hạn hôm nay (${state.todayUploadCount}/${state.maxUploadsPerDay} video)`;
      } else if (!inWindow) {
        state.statusMessage = `Ngoài khung giờ up (${state.uploadWindowStart} - ${state.uploadWindowEnd} • ${state.timezone})`;
      } else if (intervalRemainingMs > 0) {
        state.statusMessage = `Chờ giãn cách giữa các lần up: còn ${formatRemainingMs(intervalRemainingMs)}`;
      } else if (state.videos.length === 0) {
        state.statusMessage = `Đang chờ video mới từ /data (ping #${state.pingCount})`;
      } else {
        state.statusMessage = `Có ${state.videos.length} video chưa đăng trong /data`;
      }
    }

    if (
      !skipAutoUpload &&
      state.autoUpload &&
      !state.isUploading &&
      !isDailyLimitReached() &&
      inWindow &&
      intervalRemainingMs <= 0 &&
      state.videos.length > 0
    ) {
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
    syncDailyStatsDate();
    sendResponse(state);
    return true;
  }

  if (msg.type === 'SET_MAX_UPLOADS_PER_DAY') {
    const val = Math.max(0, Math.floor(Number(msg.maxUploadsPerDay) || 0));
    state.maxUploadsPerDay = val;
    chrome.storage.local.set({ uptiktok_maxUploadsPerDay: val });
    addLog(val === 0 ? 'Đã đặt giới hạn upload/ngày: Không giới hạn.' : `Đã đặt giới hạn upload/ngày: tối đa ${val} video.`);
    sendResponse({ ok: true, maxUploadsPerDay: val });
    return true;
  }

  if (msg.type === 'SAVE_SCHEDULE_CONFIG') {
    state.timezone = getSafeTimezone(msg.timezone);
    state.uploadWindowEnabled = Boolean(msg.uploadWindowEnabled);
    if (/^\d{1,2}:\d{2}$/.test(String(msg.uploadWindowStart || ''))) {
      state.uploadWindowStart = String(msg.uploadWindowStart).padStart(5, '0');
    }
    if (/^\d{1,2}:\d{2}$/.test(String(msg.uploadWindowEnd || ''))) {
      state.uploadWindowEnd = String(msg.uploadWindowEnd).padStart(5, '0');
    }
    state.minIntervalMinutes = Math.max(0, Math.floor(Number(msg.minIntervalMinutes) || 0));
    syncDailyStatsDate();
    chrome.storage.local.set({
      uptiktok_timezone: state.timezone,
      uptiktok_uploadWindowEnabled: state.uploadWindowEnabled,
      uptiktok_uploadWindowStart: state.uploadWindowStart,
      uptiktok_uploadWindowEnd: state.uploadWindowEnd,
      uptiktok_minIntervalMinutes: state.minIntervalMinutes
    });
    addLog(
      `Đã lưu lịch upload (${state.timezone}, khung ${state.uploadWindowEnabled ? `${state.uploadWindowStart}-${state.uploadWindowEnd}` : 'Mọi giờ'}, min ${state.minIntervalMinutes} phút).`
    );
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SET_AUTO_UPLOAD') {
    state.autoUpload = Boolean(msg.enabled);
    chrome.storage.local.set({ uptiktok_autoUpload: state.autoUpload });
    addLog(state.autoUpload ? 'Đã bật tự động upload TikTok.' : 'Đã tắt tự động upload TikTok.');
    sendResponse({ ok: true, autoUpload: state.autoUpload });
    return true;
  }

  if (msg.type === 'SAVE_REPORT_CONFIG') {
    state.reportEnabled = Boolean(msg.reportEnabled);
    state.telegramToken = String(msg.telegramToken || '').trim();
    state.telegramRoomId = String(msg.telegramRoomId || '').trim();
    chrome.storage.local.set({
      uptiktok_reportEnabled: state.reportEnabled,
      uptiktok_telegramToken: state.telegramToken,
      uptiktok_telegramRoomId: state.telegramRoomId
    });
    addLog('Đã lưu cấu hình báo cáo Telegram.');
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'TEST_TELEGRAM_REPORT') {
    const token = String(msg.telegramToken ?? state.telegramToken ?? '').trim();
    const roomId = String(msg.telegramRoomId ?? state.telegramRoomId ?? '').trim();
    sendTelegramMessage(
      `🔔 Test báo cáo từ UpTikTok Extension (${new Date().toLocaleString('vi-VN', { hour12: false })})`,
      { token, roomId }
    )
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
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
