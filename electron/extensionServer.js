const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { renderVideoFromKeywordDir } = require('./videoRenderer');

function getDefaultDateFolder() {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  return `day_${dd}_${mm}_${yyyy}`;
}

function sanitizeFolderName(name) {
  return (
    String(name || 'unknown')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'keyword'
  );
}

/**
 * Parse image width & height from PNG, JPEG, GIF, or WebP buffer headers.
 */
function getImageDimensions(buf) {
  if (!buf || buf.length < 24) return null;

  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }

  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP' &&
    buf.length >= 30
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff
      };
    }
    if (chunk === 'VP8L') {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      };
    }
    if (chunk === 'VP8X') {
      return {
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3)
      };
    }
  }

  // JPEG: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7)
        };
      }
      offset += 2 + segLen;
    }
  }

  return null;
}

/**
 * Format milliseconds into standard SRT timestamp HH:MM:SS,mmm
 */
function formatSrtTime(ms) {
  const totalMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  return (
    String(hours).padStart(2, '0') +
    ':' +
    String(minutes).padStart(2, '0') +
    ':' +
    String(seconds).padStart(2, '0') +
    ',' +
    String(millis).padStart(3, '0')
  );
}

/**
 * Split overly long sentences at natural punctuation (, ; : — -) without creating tiny fragments.
 */
function splitLongSentenceAtPunctuation(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const words = clean.split(/\s+/);
  // Keep normal-length sentences intact even if they contain commas
  if (words.length <= 22 && clean.length <= 130) {
    return [clean];
  }

  // Find candidate punctuation split points (comma, semicolon, colon, dash)
  const splitRegex = /[,;:—–-]\s+/g;
  const candidates = [];
  let m;
  while ((m = splitRegex.exec(clean)) !== null) {
    const splitPos = m.index + m[0].length;
    const left = clean.slice(0, m.index + 1).trim();
    const right = clean.slice(splitPos).trim();
    const leftWords = left.split(/\s+/).length;
    const rightWords = right.split(/\s+/).length;

    // Ensure neither half is too short
    if (leftWords >= 6 && rightWords >= 6 && left.length >= 25 && right.length >= 25) {
      candidates.push({
        left,
        right,
        balance: Math.abs(leftWords - rightWords)
      });
    }
  }

  if (candidates.length === 0) {
    return [clean];
  }

  candidates.sort((a, b) => a.balance - b.balance);
  const best = candidates[0];
  return [best.left, best.right];
}

/**
 * Build proper multi-line SRT and structured cues from sentence list.
 */
function buildSrtFromSentences(sentences) {
  if (!Array.isArray(sentences) || sentences.length === 0) {
    return { srt: '', cues: [] };
  }

  const expanded = [];
  for (let i = 0; i < sentences.length; i++) {
    const raw = sentences[i];
    const rawText = (typeof raw === 'string' ? raw : raw?.text || '').replace(/\s+/g, ' ').trim();
    if (!rawText) continue;
    // Keep sentence 0 (hook) as 1 concise opening scene; only split body sentences if long
    const parts = i > 0 && expanded.length < 14 ? splitLongSentenceAtPunctuation(rawText) : [rawText];
    for (const part of parts) {
      expanded.push({
        text: part,
        durationSec: parts.length === 1 ? Number(raw?.durationSec) || 0 : 0,
        imageQuery: String(raw?.imageQuery || '').trim()
      });
    }
  }

  let currentMs = 0;
  const cues = [];
  const srtBlocks = [];

  for (let i = 0; i < expanded.length; i++) {
    const item = expanded[i];
    const text = item.text;
    const wordCount = text.split(/\s+/).length;
    const rawSec = item.durationSec || Math.max(3.2, Math.min(6.5, wordCount * 0.36));
    const durationMs = Math.round(rawSec * 1000);

    const start = formatSrtTime(currentMs);
    const end = formatSrtTime(currentMs + durationMs);
    currentMs += durationMs;

    const index = cues.length + 1;
    cues.push({ index, start, end, text, imageQuery: item.imageQuery });
    srtBlocks.push(`${index}\n${start} --> ${end}\n${text}`);
  }

  return {
    srt: srtBlocks.join('\n\n'),
    cues
  };
}

class ExtensionServer {
  constructor({ onLog, onProgress, onTrendsList, onItemDone, onExtensionStatus, renderSubtitlePng }) {
    this.port = 1992;
    this.server = null;
    this.pendingCommand = null;
    this.pendingItems = null;
    this.lastPollAt = 0;
    this.isConnected = false;
    this.heartbeatTimer = null;
    this.renderingDirs = new Set();

    this.config = {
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
      ffmpegPath: '',
      videoWidth: 1080,
      videoHeight: 1920,
      scenePauseSec: 0.5,
      actionDelaySec: 1,
      bgMusicVolumePercent: 6,
      autoRenderVideo: true
    };

    this.onLog = onLog;
    this.onProgress = onProgress;
    this.onTrendsList = onTrendsList;
    this.onItemDone = onItemDone;
    this.onExtensionStatus = onExtensionStatus;
    this.renderSubtitlePng = renderSubtitlePng;
  }

  updateConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
  }

  queueCommand(command, items = null) {
    this.pendingCommand = command;
    this.pendingItems = items;
  }

  start() {
    if (this.server) return;

    this.server = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const urlPath = (req.url || '').split('?')[0];

      try {
        if (req.method === 'GET' && urlPath === '/api/poll') {
          this.lastPollAt = Date.now();
          if (!this.isConnected) {
            this.isConnected = true;
            this.onExtensionStatus?.(true);
          }

          const cmd = this.pendingCommand;
          const items = this.pendingItems;
          this.pendingCommand = null;
          this.pendingItems = null;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, command: cmd, items }));
          return;
        }

        if (req.method === 'GET' && urlPath === '/api/config') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(this.config));
          return;
        }

        if (req.method === 'GET' && urlPath === '/api/stock-status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...this.getStockStatus() }));
          return;
        }

        if (req.method === 'GET' && urlPath === '/api/uptiktok/ping') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, serverTime: Date.now(), port: this.port }));
          return;
        }

        if (req.method === 'GET' && urlPath === '/api/uptiktok/poll') {
          const host = req.headers.host || `127.0.0.1:${this.port}`;
          const videos = this.listVideos(host, 'unposted');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              serverTime: Date.now(),
              unpostedCount: videos.length,
              videos
            })
          );
          return;
        }

        if (req.method === 'GET' && (urlPath === '/data' || urlPath.startsWith('/data/'))) {
          const host = req.headers.host || `127.0.0.1:${this.port}`;
          this.handleDataAccess(urlPath, host, req, res);
          return;
        }

        if (req.method === 'GET' && (urlPath === '/api/videos/unposted' || urlPath === '/api/videos')) {
          const host = req.headers.host || `127.0.0.1:${this.port}`;
          const reqUrlObj = new URL(req.url, `http://${host}`);
          const status = urlPath === '/api/videos/unposted'
            ? 'unposted'
            : (reqUrlObj.searchParams.get('status') || 'unposted');
          const videos = this.listVideos(host, status);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, total: videos.length, videos }));
          return;
        }

        const downloadMatch = urlPath.match(/^\/api\/videos\/([^/]+)\/download$/);
        if (req.method === 'GET' && (downloadMatch || urlPath === '/api/videos/download')) {
          const reqUrlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
          const videoId = downloadMatch
            ? decodeURIComponent(downloadMatch[1])
            : reqUrlObj.searchParams.get('id') || '';
          const markPostedParam = reqUrlObj.searchParams.get('markPosted');
          const markPosted = markPostedParam !== '0' && markPostedParam !== 'false';
          this.handleDownloadVideoById(videoId, req, res, { markPosted });
          return;
        }

        const body = await this.readJsonBody(req);

        const postedMatch = urlPath.match(/^\/api\/videos\/([^/]+)\/posted$/);
        if (req.method === 'POST' && (postedMatch || urlPath === '/api/videos/mark-posted')) {
          const videoId = postedMatch
            ? decodeURIComponent(postedMatch[1])
            : String(body.id || '');
          const result = this.markVideoPosted(videoId, body, req);
          if (!result.ok) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/log') {
          this.onLog?.(body.text, body.level || 'info');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/progress') {
          this.onProgress?.(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/trends-list') {
          this.onTrendsList?.(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/check-keyword-done') {
          const result = this.checkKeywordDone(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-article') {
          const savedPath = this.saveArticleToFile(body);
          this.onLog?.(`Đã lưu bài viết: ${savedPath}`, 'info');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, path: savedPath }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-images') {
          const result = await this.downloadAndSaveImages(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-script') {
          const result = this.saveScriptAndMapImages(body);
          this.onItemDone?.(result);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/generate-script') {
          const result = await this.generateScriptWithGeminiApi(body);
          if (!result.hasContent) {
            this.onItemDone?.(result);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-scene-image') {
          const result = await this.saveSceneImage(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-segment-audio') {
          const result = this.saveSegmentAudio(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/generate-segment-tts') {
          const result = await this.generateAndSaveGeminiTtsSegment(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-music') {
          const result = await this.saveOrGetMusic(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (req.method === 'POST' && urlPath === '/api/save-audio-and-render') {
          const result = await this.saveAudioAndRenderVideo(body);
          this.onItemDone?.(result);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });

    this.server.on('error', (err) => {
      this.onLog?.(`Lỗi Extension server (cổng ${this.port}): ${err.message}`, 'error');
    });

    this.server.listen(this.port, '0.0.0.0', () => {
      const lanIps = this.getLanIps();
      const lanUrls = lanIps.map((ip) => `http://${ip}:${this.port}`).join(', ');
      this.onLog?.(
        `Extension server đang lắng nghe tại http://127.0.0.1:${this.port}${lanUrls ? ` (WLAN: ${lanUrls})` : ''}`,
        'info'
      );
    });

    this.heartbeatTimer = setInterval(() => {
      if (this.isConnected && Date.now() - this.lastPollAt > 5000) {
        this.isConnected = false;
        this.onExtensionStatus?.(false);
      }
    }, 2000);
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  getLanIps() {
    const nets = os.networkInterfaces();
    const ips = [];
    for (const ifaces of Object.values(nets)) {
      if (!Array.isArray(ifaces)) continue;
      for (const iface of ifaces) {
        if (iface.family === 'IPv4' && !iface.internal) {
          ips.push(iface.address);
        }
      }
    }
    return ips;
  }

  getDataRoot() {
    return path.join(this.config.baseDataDir || process.cwd(), 'data');
  }

  getActiveDateFolder() {
    const cfgFolder = String(this.config.dateFolder || '').trim();
    if (!cfgFolder || /^day_\d{2}_\d{2}_\d{4}$/.test(cfgFolder)) {
      return getDefaultDateFolder();
    }
    return cfgFolder;
  }

  getDateSuffix() {
    const folder = this.getActiveDateFolder();
    const match = String(folder).match(/(\d{2}_\d{2}_\d{4})$/);
    if (match) return match[1];
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yyyy = now.getFullYear();
    return `${dd}_${mm}_${yyyy}`;
  }

  getKeywordDirPath(keyword) {
    const safeKeyword = sanitizeFolderName(keyword);
    const dateSuffix = this.getDateSuffix();
    const folderName = safeKeyword.endsWith(`_${dateSuffix}`)
      ? safeKeyword
      : `${safeKeyword}_${dateSuffix}`;
    return path.join(
      this.getDataRoot(),
      this.getActiveDateFolder(),
      folderName
    );
  }

  parseDayFolderDate(folderName) {
    const match = String(folderName || '').match(/(\d{2})_(\d{2})_(\d{4})$/);
    if (!match) return null;
    const dd = Number(match[1]);
    const mm = Number(match[2]);
    const yyyy = Number(match[3]);
    const dt = new Date(yyyy, mm - 1, dd);
    if (Number.isNaN(dt.getTime())) return null;
    dt.setHours(0, 0, 0, 0);
    return dt;
  }

  isWithinDedupDays(dayDirName, dedupDays) {
    const dirDate = this.parseDayFolderDate(dayDirName);
    if (!dirDate) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.round((today.getTime() - dirDate.getTime()) / (24 * 60 * 60 * 1000));
    return diffDays >= 0 && diffDays < dedupDays;
  }

  checkKeywordDone({ keyword }) {
    const dataRoot = this.getDataRoot();
    if (!fs.existsSync(dataRoot)) {
      return { done: false, reason: '' };
    }

    const dedupDays = Math.max(1, Number(this.config.keywordDedupDays) || 3);
    const safeKeyword = sanitizeFolderName(keyword);
    const normKw = String(keyword || '').trim().toLowerCase();

    const dayEntries = fs.readdirSync(dataRoot, { withFileTypes: true });
    for (const dayEnt of dayEntries) {
      if (!dayEnt.isDirectory()) continue;
      if (!this.isWithinDedupDays(dayEnt.name, dedupDays)) continue;

      const dayDir = path.join(dataRoot, dayEnt.name);
      const kwEntries = fs.readdirSync(dayDir, { withFileTypes: true });

      for (const kwEnt of kwEntries) {
        if (!kwEnt.isDirectory()) continue;
        const kwDir = path.join(dayDir, kwEnt.name);

        let matched =
          kwEnt.name === safeKeyword ||
          new RegExp(`^${safeKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d{2}_\\d{2}_\\d{4}$`).test(
            kwEnt.name
          );

        if (!matched) {
          const scriptPath = path.join(kwDir, 'script.json');
          if (fs.existsSync(scriptPath)) {
            try {
              const scriptData = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
              if (String(scriptData.keyword || '').trim().toLowerCase() === normKw) {
                matched = true;
              }
            } catch {
              // ignore
            }
          }
        }

        if (!matched) continue;

        const videoPath = path.join(kwDir, 'video.mp4');
        if (fs.existsSync(videoPath) && fs.statSync(videoPath).size > 0) {
          return { done: true, reason: `đã có video trong ${dayEnt.name}`, videoPath };
        }
        const postedPath = path.join(kwDir, 'posted.json');
        if (fs.existsSync(postedPath)) {
          return { done: true, reason: `đã có posted.json trong ${dayEnt.name}` };
        }
      }
    }

    return { done: false, reason: '' };
  }

  listUnpostedVideos(host) {
    return this.listVideos(host, 'unposted');
  }

  getStockStatus() {
    const host = `127.0.0.1:${this.port}`;
    const unpostedCount = this.listUnpostedVideos(host).length;
    const rawMax = this.config.maxStockVideos;
    const maxStockVideos =
      rawMax === undefined || rawMax === null || rawMax === ''
        ? 10
        : Math.max(0, Number(rawMax) || 0);
    const isFull = maxStockVideos > 0 && unpostedCount >= maxStockVideos;
    const missingCount = maxStockVideos > 0 ? Math.max(0, maxStockVideos - unpostedCount) : null;
    return { unpostedCount, maxStockVideos, isFull, missingCount };
  }

  listVideos(host, status = 'all') {
    const dataRoot = this.getDataRoot();
    if (!fs.existsSync(dataRoot)) return [];
    const results = [];
    const dayEntries = fs.readdirSync(dataRoot, { withFileTypes: true });

    for (const dayEnt of dayEntries) {
      if (!dayEnt.isDirectory()) continue;
      const dayDir = path.join(dataRoot, dayEnt.name);
      const kwEntries = fs.readdirSync(dayDir, { withFileTypes: true });

      for (const kwEnt of kwEntries) {
        if (!kwEnt.isDirectory()) continue;
        const kwDir = path.join(dayDir, kwEnt.name);
        if (this.renderingDirs?.has(kwDir)) continue;
        const videoPath = path.join(kwDir, 'video.mp4');
        const postedPath = path.join(kwDir, 'posted.json');

        if (!fs.existsSync(videoPath)) continue;
        try {
          if (fs.statSync(videoPath).size <= 0) continue;
        } catch {
          continue;
        }
        const isPosted = fs.existsSync(postedPath);
        if (status === 'unposted' && isPosted) continue;
        if (status === 'posted' && !isPosted) continue;

        let downloadedAt = '';
        if (isPosted) {
          try {
            const postedData = JSON.parse(fs.readFileSync(postedPath, 'utf8'));
            downloadedAt = postedData.downloadedAt || '';
          } catch {
            // ignore
          }
        }

        let scriptData = {};
        const scriptPath = path.join(kwDir, 'script.json');
        if (fs.existsSync(scriptPath)) {
          try {
            scriptData = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
          } catch {
            scriptData = {};
          }
        }

        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(videoPath).mtimeMs;
        } catch {
          // ignore
        }

        const id = `${dayEnt.name}__${kwEnt.name}`;
        results.push({
          id,
          keyword: scriptData.keyword || kwEnt.name.replace(/_/g, ' '),
          language: scriptData.language || '',
          title: scriptData.title || '',
          hook: scriptData.hook || '',
          musicId: scriptData.musicId || '',
          musicQuery: scriptData.musicQuery || '',
          hasContent: Boolean(scriptData.hasContent),
          totalScenes: Number(scriptData.totalScenes) || 0,
          totalImages: Number(scriptData.totalImages) || 0,
          posted: isPosted,
          downloadedAt,
          dayFolder: dayEnt.name,
          kwFolder: kwEnt.name,
          folderPath: kwDir,
          mtimeMs,
          srt: scriptData.srt || '',
          folderUrl: `http://${host}/data/${encodeURIComponent(dayEnt.name)}/${encodeURIComponent(kwEnt.name)}/`,
          scriptUrl: `http://${host}/data/${encodeURIComponent(dayEnt.name)}/${encodeURIComponent(kwEnt.name)}/script.json`,
          videoUrl: `http://${host}/data/${encodeURIComponent(dayEnt.name)}/${encodeURIComponent(kwEnt.name)}/video.mp4`,
          downloadUrl: `http://${host}/api/videos/${encodeURIComponent(id)}/download`
        });
      }
    }

    results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    return results;
  }

  findVideoFolderById(videoId) {
    const dataRoot = this.getDataRoot();
    if (!videoId || !fs.existsSync(dataRoot)) return null;
    const sepIdx = videoId.indexOf('__');
    if (sepIdx <= 0) return null;

    const dayFolder = videoId.slice(0, sepIdx);
    const kwFolder = videoId.slice(sepIdx + 2);
    if (!dayFolder || !kwFolder) return null;

    const rootResolved = path.resolve(dataRoot);
    const targetDir = path.resolve(rootResolved, dayFolder, kwFolder);
    if (!targetDir.startsWith(rootResolved + path.sep)) return null;

    const videoPath = path.join(targetDir, 'video.mp4');
    if (!fs.existsSync(videoPath)) return null;

    return { targetDir, videoPath, dayFolder, kwFolder };
  }

  getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const map = {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.json': 'application/json; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.srt': 'text/plain; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg'
    };
    return map[ext] || 'application/octet-stream';
  }

  handleDataAccess(urlPath, host, req, res) {
    const dataRoot = this.getDataRoot();
    fs.mkdirSync(dataRoot, { recursive: true });
    const rootResolved = path.resolve(dataRoot);

    const rawRel = urlPath.replace(/^\/data\/?/, '');
    const decodedRel = rawRel
      .split('/')
      .filter(Boolean)
      .map((seg) => decodeURIComponent(seg));
    const targetPath = path.resolve(rootResolved, ...decodedRel);

    if (targetPath !== rootResolved && !targetPath.startsWith(rootResolved + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
      return;
    }

    if (!fs.existsSync(targetPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }

    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(targetPath, { withFileTypes: true }).map((ent) => {
        const full = path.join(targetPath, ent.name);
        let st = null;
        try {
          st = fs.statSync(full);
        } catch {
          // ignore
        }
        const relUrl = [...decodedRel, ent.name].map((s) => encodeURIComponent(s)).join('/');
        return {
          name: ent.name,
          type: ent.isDirectory() ? 'dir' : 'file',
          size: ent.isDirectory() ? 0 : st?.size || 0,
          mtimeMs: st?.mtimeMs || 0,
          url: `http://${host}/data/${relUrl}${ent.isDirectory() ? '/' : ''}`
        };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          path: '/' + decodedRel.join('/'),
          entries
        })
      );
      return;
    }

    const totalSize = stat.size;
    const contentType = this.getMimeType(targetPath);
    const range = req.headers.range;

    if (range) {
      const m = range.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(totalSize - 1, parseInt(m[2], 10)) : totalSize - 1;
        if (start >= totalSize || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType
        });
        fs.createReadStream(targetPath, { start, end }).pipe(res);
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': totalSize,
      'Accept-Ranges': 'bytes'
    });
    fs.createReadStream(targetPath).pipe(res);
  }

  markVideoPosted(videoId, meta = {}, req = null) {
    const found = this.findVideoFolderById(videoId);
    if (!found) {
      return { ok: false, error: 'Video not found' };
    }
    const postedPath = path.join(found.targetDir, 'posted.json');
    let keyword = found.kwFolder;
    const scriptPath = path.join(found.targetDir, 'script.json');
    if (fs.existsSync(scriptPath)) {
      try {
        const scriptData = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
        if (scriptData.keyword) keyword = scriptData.keyword;
      } catch {
        // ignore
      }
    }
    const payload = {
      id: videoId,
      keyword,
      downloadedAt: new Date().toISOString(),
      uploadedAt: meta.uploadedAt || new Date().toISOString(),
      source: meta.source || 'uptiktok',
      tiktokUrl: meta.tiktokUrl || '',
      caption: meta.caption || '',
      remoteAddress: req?.socket?.remoteAddress || ''
    };
    fs.writeFileSync(postedPath, JSON.stringify(payload, null, 2), 'utf8');
    this.onLog?.(`Đã đánh dấu đã đăng TikTok: ${keyword} (${videoId})`, 'info');
    return { ok: true, posted: payload };
  }

  handleDownloadVideoById(videoId, req, res, { markPosted = true } = {}) {
    const found = this.findVideoFolderById(videoId);
    if (!found) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Video not found' }));
      return;
    }

    const stat = fs.statSync(found.videoPath);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${found.kwFolder}.mp4"`
    });

    const stream = fs.createReadStream(found.videoPath);
    let completed = false;
    stream.on('end', () => {
      completed = true;
    });
    res.on('finish', () => {
      if (!completed || !markPosted) return;
      const postedPath = path.join(found.targetDir, 'posted.json');
      if (!fs.existsSync(postedPath)) {
        let keyword = found.kwFolder;
        const scriptPath = path.join(found.targetDir, 'script.json');
        if (fs.existsSync(scriptPath)) {
          try {
            const scriptData = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
            if (scriptData.keyword) keyword = scriptData.keyword;
          } catch {
            // ignore
          }
        }
        fs.writeFileSync(
          postedPath,
          JSON.stringify(
            {
              id: videoId,
              keyword,
              downloadedAt: new Date().toISOString(),
              remoteAddress: req.socket?.remoteAddress || ''
            },
            null,
            2
          ),
          'utf8'
        );
      }
    });
    stream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  }

  getKeywordDir(keyword) {
    const keywordDir = this.getKeywordDirPath(keyword);
    fs.mkdirSync(keywordDir, { recursive: true });
    return keywordDir;
  }

  saveArticleToFile({ keyword, volume, index, article, allArticles }) {
    const keywordDir = this.getKeywordDir(keyword);

    const txtContent = [
      `TỪ KHÓA: ${keyword}`,
      `TIÊU ĐỀ: ${article.title}`,
      ...(article.meta ? [`THỜI GIAN / NGUỒN: ${article.meta}`] : []),
      `NGUỒN: ${article.url}`,
      `THỜI GIAN CÀO: ${new Date().toISOString()}`,
      '='.repeat(60),
      '',
      article.content
    ].join('\n');

    const txtPath = path.join(keywordDir, `tin_${index}.txt`);
    fs.writeFileSync(txtPath, txtContent, 'utf8');

    if (Array.isArray(allArticles)) {
      const indexTxt = [
        `TỪ KHÓA: ${keyword}`,
        `LƯỢT TÌM KIẾM: ${volume || 'N/A'}`,
        `SỐ BÀI VIẾT ĐÃ LƯU: ${allArticles.length}`,
        '',
        ...allArticles.map((a, idx) => `${idx + 1}. ${a.title}\n   ${a.url}`)
      ].join('\n');
      fs.writeFileSync(path.join(keywordDir, 'thong_tin_chung.txt'), indexTxt, 'utf8');
    }

    return txtPath;
  }

  async downloadAndSaveImages({ keyword, imageUrls = [], maxImages = 40, articlesSaved = 0 }) {
    const keywordDir = this.getKeywordDir(keyword);
    const imagesDir = path.join(keywordDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });

    let savedCount = 0;
    const seenHashes = new Set();
    const batchSize = 15;

    for (let i = 0; i < imageUrls.length && savedCount < maxImages; i += batchSize) {
      const batch = imageUrls.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (url) => {
          if (savedCount >= maxImages) return;
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            const res = await fetch(url, {
              signal: controller.signal,
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
              }
            });
            clearTimeout(timer);

            if (!res.ok) return;
            const contentType = res.headers.get('content-type') || '';
            if (!contentType.startsWith('image/')) return;

            const buffer = Buffer.from(await res.arrayBuffer());
            if (buffer.length < 1024) return;

            // Require both width and height > 500px
            const dims = getImageDimensions(buffer);
            if (!dims || dims.width <= 500 || dims.height <= 500) return;

            // Skip duplicate image content
            const hash = crypto.createHash('sha256').update(buffer).digest('hex');
            if (seenHashes.has(hash)) return;
            seenHashes.add(hash);

            if (savedCount >= maxImages) return;

            savedCount++;
            const currentIdx = savedCount;
            let ext = '.jpg';
            if (contentType.includes('png')) ext = '.png';
            else if (contentType.includes('webp')) ext = '.webp';
            else if (contentType.includes('gif')) ext = '.gif';

            fs.writeFileSync(
              path.join(imagesDir, `img_${String(currentIdx).padStart(2, '0')}${ext}`),
              buffer
            );
          } catch {
            // Skip failed image
          }
        })
      );
    }

    this.onLog?.(`Đã lưu ${savedCount} ảnh (> 500x500px) vào ${imagesDir}`, 'info');
    return {
      keyword,
      folder: keywordDir,
      articlesSaved,
      imagesSaved: savedCount,
      ok: true
    };
  }

  saveScriptAndMapImages({
    folderKeyword,
    keyword,
    title = '',
    hook = '',
    musicId = '',
    musicQuery = '',
    language = '',
    hasContent,
    sentences = [],
    articlesSaved = 0
  }) {
    const keywordDir = this.getKeywordDir(folderKeyword || keyword);
    const imagesDir = path.join(keywordDir, 'images');

    let imageFiles = [];
    if (fs.existsSync(imagesDir)) {
      imageFiles = fs
        .readdirSync(imagesDir)
        .filter((f) => /\.(jpg|jpeg|png|webp|gif)$/i.test(f))
        .sort();
    }

    const { srt, cues } = buildSrtFromSentences(sentences);

    if (!hasContent || cues.length === 0) {
      const emptyPayload = {
        keyword,
        language,
        title: '',
        hook: '',
        hasContent: false,
        srt: '',
        scenes: []
      };
      fs.writeFileSync(
        path.join(keywordDir, 'script.json'),
        JSON.stringify(emptyPayload, null, 2),
        'utf8'
      );
      this.onLog?.(`Không có nội dung đủ điều kiện, đã lưu script.json rỗng cho "${keyword}".`, 'warn');
      return {
        keyword,
        folder: keywordDir,
        articlesSaved,
        imagesSaved: imageFiles.length,
        ok: true
      };
    }

    fs.writeFileSync(path.join(keywordDir, 'script.srt'), srt + '\n', 'utf8');

    const scenes = cues.map((cue, idx) => ({
      index: cue.index,
      start: cue.start,
      end: cue.end,
      text: cue.text,
      imageQuery: cue.imageQuery || keyword,
      image: imageFiles.length > 0 ? `images/${imageFiles[idx % imageFiles.length]}` : null
    }));

    const scriptJson = {
      keyword,
      language,
      title,
      hook,
      musicId,
      musicQuery,
      hasContent: true,
      totalScenes: scenes.length,
      totalImages: imageFiles.length,
      srt,
      scenes
    };

    fs.writeFileSync(
      path.join(keywordDir, 'script.json'),
      JSON.stringify(scriptJson, null, 2),
      'utf8'
    );

    this.onLog?.(
      `Đã lưu script.srt và script.json (${scenes.length} câu, ghép mỗi câu 1 ảnh từ ${imageFiles.length} ảnh > 500x500).`,
      'info'
    );

    return {
      keyword,
      folder: keywordDir,
      articlesSaved,
      imagesSaved: imageFiles.length,
      scenesCount: scenes.length,
      hasContent: scenes.length > 0,
      musicId,
      musicQuery,
      scenes,
      fullText: scenes.map((s) => s.text).join(' '),
      ok: true
    };
  }

  async generateScriptWithGeminiApi({ folderKeyword, keyword, articles = [] }) {
    const validArticles = (articles || []).filter(
      (a) =>
        a.content &&
        !a.content.startsWith('[Lỗi') &&
        !a.content.startsWith('(Không trích xuất được') &&
        a.content.trim().length > 100
    );

    const language = (this.config.videoLanguage || 'Tiếng Việt').trim();
    const totalChars = validArticles.reduce((acc, a) => acc + a.content.length, 0);
    if (validArticles.length === 0 || totalChars < 150) {
      this.onLog?.(`Không có nội dung bài viết hợp lệ cho "${keyword}", trả JSON rỗng.`, 'warn');
      return this.saveScriptAndMapImages({
        folderKeyword: folderKeyword || keyword,
        keyword,
        language,
        hasContent: false,
        articlesSaved: articles.length
      });
    }

    const apiKey = (this.config.geminiApiKey || '').trim();
    if (!apiKey) {
      this.onLog?.('Chưa nhập Gemini API Key, lưu script.json rỗng.', 'warn');
      return this.saveScriptAndMapImages({
        folderKeyword: folderKeyword || keyword,
        keyword,
        language,
        hasContent: false,
        articlesSaved: articles.length
      });
    }

    const model = (this.config.geminiModel || 'gemini-3.5-flash-lite').trim();
    const combined = validArticles
      .map((a, idx) => `--- TIN ${idx + 1}: ${a.title} ---\n${a.content}`)
      .join('\n\n')
      .slice(0, 16000);

    const catalog = this.loadMusicCatalog();
    const compactCatalog = catalog.map((t) => `${t.id}|${t.title}|${t.tags}`).join('\n');

    const prompt = [
      `Bạn là biên tập viên tin tức nóng (hot news). Hãy đọc kỹ và tổng hợp nội dung của CẢ ${validArticles.length} bài tin tức dưới đây về từ khóa "${keyword}" thành 1 bản tin hót, lôi cuốn, đầy đủ diễn biến và chi tiết quan trọng nhất.`,
      `NGÔN NGỮ ĐẦU RA BẮT BUỘC: ${language} (toàn bộ title, hook và sentences phải viết bằng ${language}).`,
      `Yêu cầu JSON:`,
      `- "hasContent": true`,
      `- "keyword": "${keyword}"`,
      `- "title": 1 tiêu đề giật gân, thu hút, chuẩn tin nóng bằng ${language}, và CUỐI tiêu đề BẮT BUỘC kèm 3 đến 5 thẻ hashtag dạng #thetag viết liền không dấu cách liên quan trực tiếp đến chủ đề/từ khóa (ví dụ: "... #tinhot #thethao #xuhuong" hoặc "... #GTA6 #GamingNews #Trending").`,
      `- "hook": 1 câu hook mở đầu CỰC NGẮN GỌN (chỉ 6 đến 12 từ, đánh thẳng vào cao trào, gây tò mò để giữ chân người xem ngay 2-3 giây đầu) bằng ${language}.`,
      `- "musicId": Chọn ĐÚNG 1 mã ID bài nhạc phù hợp nhất với cảm xúc/chủ đề bản tin từ DANH SÁCH NHẠC dưới đây.`,
      `- "sentences": Mảng gồm ĐÚNG 12 đến 15 câu thoại súc tích (tổng thời lượng đọc BẮT BUỘC TRÊN 1 PHÚT khoảng 65-85 giây) viết bằng ${language}. Câu ĐẦU TIÊN (index 0) BẮT BUỘC phải là câu hook ngắn gọn (6-12 từ, durationSec khoảng 2.5-3.5s) để thu hút người xem ngay lập tức; các câu tiếp theo kể đầy đủ diễn biến hấp dẫn từ các bài báo (khoảng 12-18 từ/câu, durationSec từ 4.5 đến 6.5). Mỗi phần tử gồm:`,
      `  + "text": câu thoại bằng ${language}.`,
      `  + "durationSec": số giây đọc câu đó.`,
      `  + "imageQuery": 1 cụm từ khóa tìm kiếm Google Images GIÀU TỪ KHÓA bằng TIẾNG ANH (8-12 từ khóa chi tiết gắn với tin tức đó: luôn kết hợp tên sự kiện/vụ việc chính + nhân vật/tổ chức + địa điểm + bối cảnh + năm/news để Google Images trả về đúng ảnh thời sự của vụ việc; ví dụ: "David Alston Milwaukee mosque shooting volunteer security guard tribute 2026 news", "Jeffrey Norman Milwaukee police chief mosque shooting press conference 2026").`,
      ...(compactCatalog ? ['', `DANH SÁCH NHẠC (id|tên|tags):`, compactCatalog] : []),
      ``,
      `NỘI DUNG ${validArticles.length} TIN TỨC:`,
      combined
    ].join('\n');

    this.onLog?.(`Đang gọi Gemini API (${model} • ${language}) tổng hợp kịch bản JSON/SRT cho "${keyword}"...`, 'info');

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                hasContent: { type: 'BOOLEAN' },
                keyword: { type: 'STRING' },
                title: { type: 'STRING' },
                hook: { type: 'STRING' },
                musicId: { type: 'STRING' },
                sentences: {
                  type: 'ARRAY',
                  items: {
                    type: 'OBJECT',
                    properties: {
                      text: { type: 'STRING' },
                      durationSec: { type: 'NUMBER' },
                      imageQuery: { type: 'STRING' }
                    },
                    required: ['text', 'durationSec', 'imageQuery']
                  }
                }
              },
              required: ['hasContent', 'keyword', 'title', 'hook', 'musicId', 'sentences']
            }
          }
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }

      let rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      rawText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(rawText);

      const sentences = Array.isArray(parsed.sentences) ? parsed.sentences : [];
      if (sentences.length === 0) {
        this.onLog?.(`Gemini trả về sentences rỗng: ${rawText.slice(0, 250)}`, 'warn');
      }

      let finalTitle = String(parsed.title || '').trim();
      if (finalTitle && !/#[^\s#]+/.test(finalTitle)) {
        const kwTag = String(parsed.keyword || keyword || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9]+/g, '');
        const fallbackTags = [kwTag ? `#${kwTag}` : '', '#news', '#trending'].filter(Boolean).join(' ');
        finalTitle = `${finalTitle} ${fallbackTags}`.trim();
      }

      const scriptResult = this.saveScriptAndMapImages({
        folderKeyword: folderKeyword || keyword,
        keyword: parsed.keyword || keyword,
        title: finalTitle,
        hook: parsed.hook || '',
        musicId: String(parsed.musicId || ''),
        language,
        hasContent: sentences.length > 0,
        sentences,
        articlesSaved: articles.length
      });

      return scriptResult;
    } catch (err) {
      this.onLog?.(`Lỗi Gemini API cho "${keyword}": ${err.message}`, 'error');
      return this.saveScriptAndMapImages({
        folderKeyword: folderKeyword || keyword,
        keyword,
        language,
        hasContent: false,
        articlesSaved: articles.length
      });
    }
  }

  async saveSceneImage({ folderKeyword, keyword, sceneIndex, imageUrls = [] }) {
    const keywordDir = this.getKeywordDir(folderKeyword || keyword);
    const imagesDir = path.join(keywordDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });

    // Build hash set of already-saved images in this keyword folder to avoid duplicates
    const seenHashes = new Set();
    for (const f of fs.readdirSync(imagesDir)) {
      if (/\.(jpg|jpeg|png|webp|gif)$/i.test(f)) {
        try {
          const existingBuf = fs.readFileSync(path.join(imagesDir, f));
          seenHashes.add(crypto.createHash('sha256').update(existingBuf).digest('hex'));
        } catch {
          // ignore
        }
      }
    }

    // Check top 10 candidates in order and pick the first valid unique image (>500x500)
    const topCandidates = imageUrls.slice(0, 10);
    let best = null;
    for (const url of topCandidates) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(url, {
          signal: controller.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
          }
        });
        clearTimeout(timer);
        if (!res.ok) continue;
        const ct = res.headers.get('content-type') || '';
        if (!ct.startsWith('image/')) continue;
        const buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.length < 1024) continue;
        const dims = getImageDimensions(buffer);
        if (!dims || dims.width <= 500 || dims.height <= 500) continue;
        const hash = crypto.createHash('sha256').update(buffer).digest('hex');
        if (seenHashes.has(hash)) continue;
        best = {
          buffer,
          ct,
          hash,
          width: dims.width,
          height: dims.height
        };
        break;
      } catch {
        // try next candidate
      }
    }

    let savedRelPath = '';
    if (best) {
      seenHashes.add(best.hash);
      let ext = '.jpg';
      if (best.ct.includes('png')) ext = '.png';
      else if (best.ct.includes('webp')) ext = '.webp';
      else if (best.ct.includes('gif')) ext = '.gif';

      const fileName = `scene_${String(sceneIndex).padStart(3, '0')}${ext}`;
      fs.writeFileSync(path.join(imagesDir, fileName), best.buffer);
      savedRelPath = `images/${fileName}`;
      this.onLog?.(
        `Đã chọn ảnh tốt nhất (${best.width}x${best.height}) cho phân đoạn ${sceneIndex}: ${savedRelPath}`,
        'info'
      );
    }

    if (savedRelPath) {
      const scriptJsonPath = path.join(keywordDir, 'script.json');
      if (fs.existsSync(scriptJsonPath)) {
        const scriptData = JSON.parse(fs.readFileSync(scriptJsonPath, 'utf8'));
        const scene = (scriptData.scenes || []).find((s) => s.index === sceneIndex);
        if (scene) {
          scene.image = savedRelPath;
          scriptData.totalImages = fs
            .readdirSync(imagesDir)
            .filter((f) => /\.(jpg|jpeg|png|webp|gif)$/i.test(f)).length;
          fs.writeFileSync(scriptJsonPath, JSON.stringify(scriptData, null, 2), 'utf8');
        }
      }
    } else {
      this.onLog?.(`Không tìm được ảnh >500x500 phù hợp cho phân đoạn ${sceneIndex}.`, 'warn');
    }

    return { savedRelPath };
  }

  saveSegmentAudio({ folderKeyword, keyword, sceneIndex, audioDataUrl = '', mimeType = '', durationSec = 0 }) {
    const keywordDir = this.getKeywordDir(folderKeyword || keyword);
    const audioDir = path.join(keywordDir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    let relAudioPath = '';
    if (audioDataUrl && audioDataUrl.includes('base64,')) {
      const base64Data = audioDataUrl.split('base64,')[1];
      let ext = '.wav';
      if (mimeType.includes('mpeg') || mimeType.includes('mp3')) ext = '.mp3';
      else if (mimeType.includes('ogg')) ext = '.ogg';
      else if (mimeType.includes('mp4') || mimeType.includes('aac')) ext = '.m4a';
      else if (mimeType.includes('webm')) ext = '.webm';

      const fileName = `seg_${String(sceneIndex).padStart(3, '0')}${ext}`;
      fs.writeFileSync(path.join(audioDir, fileName), Buffer.from(base64Data, 'base64'));
      relAudioPath = `audio/${fileName}`;
    }

    const scriptJsonPath = path.join(keywordDir, 'script.json');
    if (fs.existsSync(scriptJsonPath)) {
      const scriptData = JSON.parse(fs.readFileSync(scriptJsonPath, 'utf8'));
      const scene = (scriptData.scenes || []).find((s) => s.index === sceneIndex);
      if (scene) {
        if (relAudioPath) scene.audio = relAudioPath;
        if (durationSec > 0) scene.durationSec = Number(durationSec);
        fs.writeFileSync(scriptJsonPath, JSON.stringify(scriptData, null, 2), 'utf8');
      }
    }

    this.onLog?.(
      `Đã lưu audio phân đoạn ${sceneIndex} (${Number(durationSec || 0).toFixed(2)}s): ${relAudioPath}`,
      'info'
    );
    return { relAudioPath, durationSec };
  }

  pcmToWavBuffer(rawBuffer, mimeType = '') {
    if (rawBuffer.length >= 44 && rawBuffer.subarray(0, 4).toString('ascii') === 'RIFF') {
      const byteRate = rawBuffer.readUInt32LE(28) || 48000;
      const durationSec = Math.max(0.1, (rawBuffer.length - 44) / byteRate);
      return { wavBuffer: rawBuffer, durationSec };
    }

    const rateMatch = String(mimeType).match(/rate=(\d+)/i);
    const chMatch = String(mimeType).match(/channels=(\d+)/i);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const channels = chMatch ? Number(chMatch[1]) : 1;
    const bitsPerSample = 16;
    const byteRate = sampleRate * channels * (bitsPerSample / 8);
    const blockAlign = channels * (bitsPerSample / 8);

    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + rawBuffer.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(rawBuffer.length, 40);

    const wavBuffer = Buffer.concat([header, rawBuffer]);
    const durationSec = Math.max(0.1, rawBuffer.length / byteRate);
    return { wavBuffer, durationSec };
  }

  async generateGeminiTtsAudio({ text, voiceName = 'Kore', style = '', model = '', apiKey = '' }) {
    const resolvedApiKey = (apiKey || this.config.geminiApiKey || '').trim();
    if (!resolvedApiKey) {
      throw new Error('Chưa nhập Gemini API Key trong Cài đặt.');
    }

    const cleanText = String(text || '').trim();
    if (!cleanText) {
      throw new Error('Nội dung phân đoạn rỗng, không thể tạo TTS.');
    }

    const ttsModel = (model || this.config.geminiTtsModel || 'gemini-3.8-flash-tts').trim();
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      ttsModel
    )}:generateContent?key=${encodeURIComponent(resolvedApiKey)}`;

    const cleanStyle = String(style || '').trim();
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

    const callApi = async (parts, chosenVoice) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: chosenVoice || 'Kore'
                }
              }
            }
          }
        })
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    };

    const maxAttempts = 4;
    let lastError = 'Gemini TTS thất bại.';
    let useStyle = Boolean(cleanStyle);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let parts;
      if (useStyle && this._ttsSpeechMetadataUnsupported !== true) {
        parts = [{ text: cleanText, speechMetadata: { style: cleanStyle } }];
      } else if (useStyle) {
        parts = [{ text: `# AUDIO PROFILE\nStyle: ${cleanStyle}\n\n#### TRANSCRIPT\n${cleanText}` }];
      } else {
        parts = [{ text: cleanText }];
      }

      let resp;
      try {
        resp = await callApi(parts, voiceName);
      } catch (netErr) {
        lastError = netErr.message || 'Lỗi mạng khi gọi Gemini TTS';
        if (attempt < maxAttempts) {
          const waitMs = attempt * 4000;
          this.onLog?.(`Gemini TTS lỗi mạng (${lastError}), thử lại sau ${waitMs / 1000}s...`, 'warn');
          await sleepMs(waitMs);
          continue;
        }
        throw new Error(lastError);
      }

      if (!resp.ok && useStyle && resp.status === 400) {
        const errMsg = resp.data?.error?.message || '';
        if (/speechMetadata|unknown name/i.test(errMsg)) {
          this._ttsSpeechMetadataUnsupported = true;
          const delimitedPrompt = `# AUDIO PROFILE\nStyle: ${cleanStyle}\n\n#### TRANSCRIPT\n${cleanText}`;
          resp = await callApi([{ text: delimitedPrompt }], voiceName);
        }
      }

      if (!resp.ok) {
        const errMsg = resp.data?.error?.message || `Gemini TTS HTTP ${resp.status}`;
        lastError = errMsg;
        const isRetryable = resp.status === 429 || resp.status >= 500;
        if (isRetryable && attempt < maxAttempts) {
          const retryMatch = errMsg.match(/retry in\s+([\d.]+)s/i);
          const waitMs = retryMatch
            ? Math.min(30000, Math.max(3000, Math.ceil(Number(retryMatch[1]) * 1000) + 500))
            : attempt * 5000;
          this.onLog?.(
            `Gemini TTS (${voiceName}) gặp HTTP ${resp.status}, đợi ${(waitMs / 1000).toFixed(1)}s rồi thử lại (lần ${attempt}/${maxAttempts})...`,
            'warn'
          );
          await sleepMs(waitMs);
          continue;
        }
        throw new Error(errMsg);
      }

      const candidate = resp.data?.candidates?.[0];
      const respParts = candidate?.content?.parts || [];
      const audioPart = respParts.find((p) => p.inlineData?.data);
      if (audioPart?.inlineData?.data) {
        const rawBuf = Buffer.from(audioPart.inlineData.data, 'base64');
        const mimeType = audioPart.inlineData.mimeType || 'audio/L16;rate=24000';
        const { wavBuffer, durationSec } = this.pcmToWavBuffer(rawBuf, mimeType);
        return {
          audioDataUrl: `data:audio/wav;base64,${wavBuffer.toString('base64')}`,
          mimeType: 'audio/wav',
          durationSec
        };
      }

      const finishReason = candidate?.finishReason || resp.data?.promptFeedback?.blockReason || 'NO_AUDIO';
      lastError = `Gemini TTS không trả về dữ liệu audio (${finishReason}).`;
      if (attempt < maxAttempts) {
        // Drop style wrapper on next attempt in case it confused the model into returning text
        useStyle = false;
        const waitMs = attempt * 2500;
        this.onLog?.(
          `Gemini TTS (${voiceName}) không trả audio (${finishReason}), thử lại không kèm style sau ${waitMs / 1000}s...`,
          'warn'
        );
        await sleepMs(waitMs);
        continue;
      }
    }

    throw new Error(lastError);
  }

  async generateAndSaveGeminiTtsSegment({ folderKeyword, keyword, sceneIndex, text, voiceName, style }) {
    const ttsRes = await this.generateGeminiTtsAudio({ text, voiceName, style });
    const saved = this.saveSegmentAudio({
      folderKeyword,
      keyword,
      sceneIndex,
      audioDataUrl: ttsRes.audioDataUrl,
      mimeType: ttsRes.mimeType,
      durationSec: ttsRes.durationSec
    });
    return { ...saved, voiceName };
  }

  getMusicDir() {
    const musicDir = path.join(this.config.baseDataDir || process.cwd(), 'music');
    fs.mkdirSync(musicDir, { recursive: true });
    return musicDir;
  }

  loadMusicCatalog() {
    const catalogPath = path.join(this.getMusicDir(), 'catalog.json');
    if (!fs.existsSync(catalogPath)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  async ensureMusicById(musicId) {
    const musicDir = this.getMusicDir();
    const catalog = this.loadMusicCatalog();
    const track = catalog.find((t) => String(t.id) === String(musicId));
    if (!track || !track.url) {
      return this.pickExistingMusic(musicDir, '');
    }

    const safeTitle = sanitizeFolderName(track.title || 'track');
    const fileName = `${track.id}_${safeTitle}.mp3`;
    const targetPath = path.join(musicDir, fileName);

    if (fs.existsSync(targetPath)) {
      this.onLog?.(`Nhạc "${fileName}" đã có sẵn trong music/, không tải lại.`, 'info');
      return targetPath;
    }

    try {
      this.onLog?.(`Đang tải nhạc nền phù hợp (${fileName}) từ catalog...`, 'info');
      const res = await fetch(track.url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4096) throw new Error('File nhạc quá nhỏ');
      fs.writeFileSync(targetPath, buf);
      this.onLog?.(`Đã lưu nhạc nền vào music/: ${fileName}`, 'info');
      return targetPath;
    } catch (err) {
      this.onLog?.(`Lỗi tải nhạc ${fileName} (${err.message}), dùng nhạc có sẵn...`, 'warn');
      return this.pickExistingMusic(musicDir, '');
    }
  }

  pickExistingMusic(musicDir, musicQuery = '') {
    if (!fs.existsSync(musicDir)) return '';
    const files = fs
      .readdirSync(musicDir)
      .filter((f) => /\.(mp3|wav|m4a|ogg)$/i.test(f));
    if (files.length === 0) return '';

    const terms = String(musicQuery || '')
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);
    if (terms.length > 0) {
      const matched = files.find((f) => terms.some((t) => f.toLowerCase().includes(t)));
      if (matched) return path.join(musicDir, matched);
    }

    const chosen = files[Math.floor(Math.random() * files.length)];
    return path.join(musicDir, chosen);
  }

  async saveOrGetMusic({ title = '', mp3Url = '', musicQuery = '' }) {
    const musicDir = this.getMusicDir();

    if (!mp3Url) {
      const fallback = this.pickExistingMusic(musicDir, musicQuery);
      if (fallback) {
        this.onLog?.(`Dùng nhạc có sẵn trong thư mục music: ${path.basename(fallback)}`, 'info');
      } else {
        this.onLog?.('Không thấy tab Mixkit và thư mục music/ đang trống.', 'warn');
      }
      return { musicPath: fallback };
    }

    const safeName = sanitizeFolderName(title || path.basename(mp3Url.split('?')[0], '.mp3') || 'mixkit_track');
    const targetPath = path.join(musicDir, `${safeName}.mp3`);

    if (fs.existsSync(targetPath)) {
      this.onLog?.(`Nhạc "${safeName}.mp3" đã có sẵn trong music/, không tải lại.`, 'info');
      return { musicPath: targetPath };
    }

    try {
      const res = await fetch(mp3Url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4096) throw new Error('File nhạc quá nhỏ');
      fs.writeFileSync(targetPath, buf);
      this.onLog?.(`Đã tải nhạc nền Mixkit vào music/: ${safeName}.mp3`, 'info');
      return { musicPath: targetPath };
    } catch (err) {
      this.onLog?.(`Lỗi tải nhạc Mixkit (${err.message}), dùng nhạc có sẵn trong music/...`, 'warn');
      return { musicPath: this.pickExistingMusic(musicDir, musicQuery) };
    }
  }

  async saveAudioAndRenderVideo({
    folderKeyword,
    keyword,
    audioDataUrl = '',
    mimeType = '',
    durationSec = 0,
    bgMusicPath = '',
    musicQuery = '',
    articlesSaved = 0,
    imagesSaved = 0
  }) {
    const keywordDir = this.getKeywordDir(folderKeyword || keyword);
    let audioPath = '';

    if (audioDataUrl && audioDataUrl.includes('base64,')) {
      const base64Data = audioDataUrl.split('base64,')[1];
      let ext = '.wav';
      if (mimeType.includes('mpeg') || mimeType.includes('mp3')) ext = '.mp3';
      else if (mimeType.includes('ogg')) ext = '.ogg';
      else if (mimeType.includes('mp4') || mimeType.includes('aac')) ext = '.m4a';
      else if (mimeType.includes('webm')) ext = '.webm';

      audioPath = path.join(keywordDir, `audio${ext}`);
      fs.writeFileSync(audioPath, Buffer.from(base64Data, 'base64'));
    }

    // Recalculate exact SRT timestamps if per-segment durations were recorded
    const pauseMs = Math.round(Math.max(0, Number(this.config.scenePauseSec ?? 0.5)) * 1000);
    let chosenMusicId = '';
    const scriptJsonPath = path.join(keywordDir, 'script.json');
    if (fs.existsSync(scriptJsonPath)) {
      const scriptData = JSON.parse(fs.readFileSync(scriptJsonPath, 'utf8'));
      chosenMusicId = scriptData.musicId || '';
      if (Array.isArray(scriptData.scenes) && scriptData.scenes.some((s) => s.durationSec > 0)) {
        let currentMs = 0;
        const srtBlocks = [];
        for (const s of scriptData.scenes) {
          const segMs = Math.round(Math.max(1.0, Number(s.durationSec) || 3.5) * 1000);
          s.start = formatSrtTime(currentMs);
          s.end = formatSrtTime(currentMs + segMs);
          currentMs += segMs + pauseMs;
          srtBlocks.push(`${s.index}\n${s.start} --> ${s.end}\n${s.text}`);
        }
        scriptData.srt = srtBlocks.join('\n\n');
        fs.writeFileSync(scriptJsonPath, JSON.stringify(scriptData, null, 2), 'utf8');
        fs.writeFileSync(path.join(keywordDir, 'script.srt'), scriptData.srt + '\n', 'utf8');
      }
    }

    const resolvedMusicPath =
      (bgMusicPath && fs.existsSync(bgMusicPath) && bgMusicPath) ||
      (chosenMusicId ? await this.ensureMusicById(chosenMusicId) : '') ||
      this.pickExistingMusic(this.getMusicDir(), musicQuery);

    let videoPath = null;
    if (this.config.autoRenderVideo !== false) {
      this.renderingDirs.add(keywordDir);
      try {
        videoPath = await renderVideoFromKeywordDir({
          keywordDir,
          ffmpegPath: this.config.ffmpegPath,
          width: Number(this.config.videoWidth) || 1080,
          height: Number(this.config.videoHeight) || 1920,
          audioPath,
          audioDurationSec: Number(durationSec) || 0,
          bgMusicPath: resolvedMusicPath,
          bgMusicVolume: Math.max(0, Math.min(1, (Number(this.config.bgMusicVolumePercent ?? 6)) / 100)),
          scenePauseSec: Number(this.config.scenePauseSec ?? 0.5),
          renderSubtitlePng: this.renderSubtitlePng,
          onLog: this.onLog
        });
      } catch (vidErr) {
        this.onLog?.(`Lỗi render video cho "${keyword}": ${vidErr.message}`, 'error');
      } finally {
        this.renderingDirs.delete(keywordDir);
      }
    }

    return {
      keyword,
      folder: keywordDir,
      articlesSaved,
      imagesSaved,
      audioPath,
      videoPath,
      ok: true
    };
  }
}

module.exports = {
  ExtensionServer,
  getDefaultDateFolder
};
