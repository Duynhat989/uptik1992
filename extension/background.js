const SERVER_URL = 'http://127.0.0.1:1992';

let state = {
  electronConnected: false,
  isRunning: false,
  stopRequested: false,
  statusMessage: 'Đang chờ kết nối Electron...',
  config: null
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const IMAGE_RETRY_DELAY_MS = 4 * 60 * 1000;
const MAX_IMAGE_RETRIES = 5;
const NEWS_RETRY_DELAY_MS = 3 * 60 * 1000;
const MAX_NEWS_RETRIES = 3;
const TRENDS_RECHECK_DELAY_MS = 4 * 60 * 60 * 1000;
const STOCK_CHECK_INTERVAL_MS = 30 * 1000;

function parseSearchVolume(volumeStr) {
  const raw = String(volumeStr || '').trim().toUpperCase();
  if (!raw) return 0;
  const m = raw.replace(/,/g, '').match(/([\d.]+)\s*(TR|M|B|K|N)?/);
  if (!m) return 0;
  let num = parseFloat(m[1]);
  if (Number.isNaN(num)) return 0;
  const suffix = m[2] || '';
  if (suffix === 'B') num *= 1e9;
  else if (suffix === 'M' || suffix === 'TR') num *= 1e6;
  else if (suffix === 'K' || suffix === 'N') num *= 1e3;
  return num;
}

async function fetchStockStatus() {
  try {
    const res = await fetch(`${SERVER_URL}/api/stock-status`);
    if (!res.ok) return { isFull: false, unpostedCount: 0, maxStockVideos: 0, missingCount: null };
    return await res.json();
  } catch {
    return { isFull: false, unpostedCount: 0, maxStockVideos: 0, missingCount: null };
  }
}

async function sleepWithStop(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (state.stopRequested) return false;
    await sleep(Math.min(1000, end - Date.now()));
  }
  return !state.stopRequested;
}

async function apiPost(endpoint, body) {
  const res = await fetch(`${SERVER_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

async function sendLog(text, level = 'info') {
  state.statusMessage = text;
  try {
    await apiPost('/api/log', { text, level });
  } catch {
    // ignore if Electron is offline
  }
}

async function sendProgress(payload) {
  try {
    await apiPost('/api/progress', payload);
  } catch {
    // ignore
  }
}

function withUSRegion(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.hostname.includes('google.') && u.pathname.includes('/search')) {
      if (!u.searchParams.has('gl')) u.searchParams.set('gl', 'us');
    }
    return u.toString();
  } catch {
    return urlStr;
  }
}

function navigateTab(tabId, url, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        done();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.update(tabId, { url, active: true }, () => {
      if (chrome.runtime.lastError) done();
    });

    setTimeout(done, timeoutMs);
  });
}

function waitForTabComplete(tabId, timeoutMs = 18000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        done();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(done, timeoutMs);
  });
}

async function execInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args
  });
  return results?.[0]?.result;
}

async function waitForSelectorInTab(tabId, selector, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (state.stopRequested) return false;
    try {
      const found = await execInTab(
        tabId,
        (sel) => document.querySelectorAll(sel).length > 0,
        [selector]
      );
      if (found) return true;
    } catch {
      // Tab might be mid-navigation
    }
    await sleep(400);
  }
  return false;
}

async function searchGoogleImagesInTab(tabId, query, maxCandidates = 15) {
  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&udm=2&gl=us`;
  await navigateTab(tabId, url, 20000);
  await waitForSelectorInTab(tabId, '#search img, #islrg img, [role="main"] img', 7000);
  await sleep(600);
  await execInTab(tabId, () => window.scrollBy(0, window.innerHeight * 1.2)).catch(() => {});
  await sleep(500);

  return await execInTab(
    tabId,
    (limit) => {
      const urls = [];
      const seen = new Set();
      const addUrl = (u) => {
        if (!u || typeof u !== 'string') return;
        if (!u.startsWith('http://') && !u.startsWith('https://')) return;
        if (
          u.includes('google.com/images/branding') ||
          u.includes('gstatic.com/images/branding') ||
          u.includes('encrypted-tbn0.gstatic.com') ||
          u.includes('encrypted-tbn1.gstatic.com') ||
          u.includes('encrypted-tbn2.gstatic.com') ||
          u.includes('encrypted-tbn3.gstatic.com') ||
          u.includes('favicon')
        ) {
          return;
        }
        if (!seen.has(u)) {
          seen.add(u);
          urls.push(u);
        }
      };

      const anchors = Array.from(document.querySelectorAll('a[href*="imgurl="]'));
      for (const a of anchors) {
        try {
          const imgurl = new URL(a.href).searchParams.get('imgurl');
          if (imgurl) addUrl(imgurl);
        } catch {
          // ignore
        }
        if (urls.length >= limit) break;
      }

      if (urls.length < limit) {
        const html = document.documentElement.innerHTML;
        const regex = /\["(https?:\/\/[^"\\]+)",\s*(\d{3,5}),\s*(\d{3,5})\]/g;
        let match;
        while ((match = regex.exec(html)) !== null) {
          const rawUrl = match[1].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&');
          const h = Number(match[2]);
          const w = Number(match[3]);
          if (w > 500 && h > 500) {
            addUrl(rawUrl);
          }
          if (urls.length >= limit) break;
        }
      }

      const imgs = Array.from(
        document.querySelectorAll('#search img, #islrg img, [role="main"] img, img')
      );
      for (const img of imgs) {
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (w <= 500 || h <= 500) continue;
        const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
        addUrl(src);
        if (urls.length >= limit) break;
      }
      return urls.slice(0, limit);
    },
    [maxCandidates]
  );
}

async function fetchGoogleNewsCards(tabId, newsListUrl, maxArticles, skipNavigate = false) {
  if (!skipNavigate) {
    await navigateTab(tabId, newsListUrl, 25000);
  }
  await waitForSelectorInTab(tabId, '#search a, #rso a', 8000);
  await sleep(700);

  return await execInTab(
    tabId,
    (limit) => {
      const results = [];
      const seen = new Set();
      const container =
        document.querySelector('#search') || document.querySelector('#rso') || document.body;
      const anchors = Array.from(
        container.querySelectorAll(
          'a.aJWbwf, [data-news-doc-id] a, a[href*="/goto?url="], a[href^="http"]'
        )
      );

      for (const a of anchors) {
        const href = a.href;
        if (!href) continue;
        const isGoto = href.includes('/goto?url=');
        if (!isGoto) {
          if (
            href.includes('google.com/') ||
            href.includes('google.com.vn/') ||
            href.includes('gstatic.com/') ||
            href.includes('accounts.google.') ||
            href.includes('support.google.') ||
            href.includes('policies.google.')
          ) {
            continue;
          }
        }

        const headingEl = a.querySelector('.n0jPhd, [role="heading"], h3, .MBeuO');
        const title = (headingEl?.innerText || a.innerText || a.textContent || '')
          .trim()
          .replace(/\s+/g, ' ');
        if (!title || title.length < 10) continue;

        const source = (a.querySelector('.MgUUmf span')?.innerText || '').trim();
        const time = (a.querySelector('.OSrXXb span')?.innerText || '').trim();
        const meta = [time, source].filter(Boolean).join(' · ');
        const docId = a.closest('[data-news-doc-id]')?.getAttribute('data-news-doc-id') || '';

        if (!seen.has(href)) {
          seen.add(href);
          results.push({ url: href, title, meta, docId });
          if (results.length >= limit) break;
        }
      }
      return results;
    },
    [maxArticles]
  );
}

async function findAndSaveSceneImage({ tabId, keyword, scene, scenePos, totalScenes, itemIndex = 0, totalItems = 1 }) {
  const query = scene.imageQuery || keyword;
  let lastErrorMsg = '';
  let currentTabId = tabId;

  for (let attempt = 0; attempt <= MAX_IMAGE_RETRIES; attempt++) {
    if (state.stopRequested) return { saved: false, tabId: currentTabId };

    if (attempt > 0) {
      await sendLog(
        `Không tìm được ảnh phân đoạn ${scenePos}/${totalScenes} (${lastErrorMsg}). Đóng tab, chờ 4 phút rồi mở tab mới thử lại (lần ${attempt}/${MAX_IMAGE_RETRIES})...`,
        'warn'
      );
      await sendProgress({
        currentIndex: itemIndex,
        total: totalItems,
        keyword,
        status: 'waiting',
        waitLabel: `Chờ tìm lại ảnh phân đoạn ${scenePos}/${totalScenes} (${attempt}/${MAX_IMAGE_RETRIES})`,
        waitUntil: Date.now() + IMAGE_RETRY_DELAY_MS
      });
      if (currentTabId) {
        await chrome.tabs.remove(currentTabId).catch(() => {});
        currentTabId = null;
      }
      const shouldContinue = await sleepWithStop(IMAGE_RETRY_DELAY_MS);
      if (!shouldContinue) return { saved: false, tabId: currentTabId };

      await sendProgress({
        currentIndex: itemIndex,
        total: totalItems,
        keyword,
        status: 'running',
        waitLabel: '',
        waitUntil: 0
      });
      const newTab = await chrome.tabs.create({ url: 'about:blank', active: true });
      currentTabId = newTab.id;
      await sendLog(`Thử lại tìm ảnh phân đoạn ${scenePos}/${totalScenes} trên tab mới (lần ${attempt}/${MAX_IMAGE_RETRIES}): "${query}"`);
    }

    try {
      const candidateUrls = await searchGoogleImagesInTab(currentTabId, query, 10);
      if (!Array.isArray(candidateUrls) || candidateUrls.length === 0) {
        lastErrorMsg = 'không có kết quả ảnh từ Google Images';
        continue;
      }

      const imgSaveRes = await apiPost('/api/save-scene-image', {
        folderKeyword: keyword,
        keyword,
        sceneIndex: scene.index,
        imageUrls: candidateUrls
      });
      if (imgSaveRes?.savedRelPath) {
        return { saved: true, tabId: currentTabId };
      }
      lastErrorMsg = 'không có ảnh >500x500 hợp lệ';
    } catch (imgErr) {
      lastErrorMsg = imgErr?.message || String(imgErr);
    }
  }

  if (!state.stopRequested) {
    await sendLog(
      `Lỗi: Không tìm được ảnh phân đoạn ${scenePos}/${totalScenes} ("${query}") sau ${MAX_IMAGE_RETRIES} lần thử lại (${lastErrorMsg}).`,
      'error'
    );
  }
  return { saved: false, tabId: currentTabId };
}

async function getWorkingTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    tabs[0]?.id &&
    !tabs[0].url?.includes('kokoroweb.app') &&
    !tabs[0].url?.includes('mixkit.co')
  ) {
    return tabs[0].id;
  }
  const allTabs = await chrome.tabs.query({ currentWindow: true });
  const nonHelper = allTabs.find(
    (t) => !t.url?.includes('kokoroweb.app') && !t.url?.includes('mixkit.co')
  );
  if (nonHelper?.id) return nonHelper.id;
  const created = await chrome.tabs.create({ url: 'about:blank' });
  return created.id;
}

async function fetchMusicFromMixkitOrLocal(musicQuery) {
  const mixkitTabs = await chrome.tabs.query({ url: '*://mixkit.co/free-stock-music/*' });
  const fallbackTabs =
    mixkitTabs.length > 0 ? mixkitTabs : await chrome.tabs.query({ url: '*://mixkit.co/*' });

  if (fallbackTabs.length === 0) {
    await sendLog('Không thấy tab mixkit.co/free-stock-music đang mở, sẽ dùng nhạc trong thư mục music/.', 'info');
    return await apiPost('/api/save-music', { mp3Url: '', title: '', musicQuery });
  }

  const mixkitTabId = fallbackTabs[0].id;
  const searchUrl = `https://mixkit.co/free-stock-music/?q=${encodeURIComponent(musicQuery || 'breaking news')}`;
  await sendLog(`Đang tìm nhạc nền Mixkit cho "${musicQuery}"...`);
  await navigateTab(mixkitTabId, searchUrl, 25000);
  await sleep(1200);

  const track = await execInTab(mixkitTabId, () => {
    // 1. Mixkit card attribute data-audio-player-preview-url-value
    const card = document.querySelector('[data-audio-player-preview-url-value]');
    if (card) {
      const mp3Url = card.getAttribute('data-audio-player-preview-url-value') || '';
      const titleEl =
        card.closest('.item-grid-card, .audio-card, article, div')?.querySelector('h2, h3, .item-grid-card__title, a[title]') ||
        card.querySelector('h2, h3');
      const title = (titleEl?.innerText || titleEl?.getAttribute('title') || '').trim();
      if (mp3Url) return { mp3Url, title };
    }

    // 2. Fallback: <audio> src or assets.mixkit.co/music/*.mp3 in HTML
    const audioEl = document.querySelector('audio[src*=".mp3"], audio source[src*=".mp3"]');
    if (audioEl?.src) {
      return { mp3Url: audioEl.src, title: '' };
    }

    const htmlMatch = document.documentElement.innerHTML.match(
      /https:\/\/assets\.mixkit\.co\/music\/[^"'\s]+\.mp3/
    );
    if (htmlMatch) {
      return { mp3Url: htmlMatch[0], title: '' };
    }
    return null;
  }).catch(() => null);

  return await apiPost('/api/save-music', {
    mp3Url: track?.mp3Url || '',
    title: track?.title || '',
    musicQuery
  });
}

async function getKokoroTabId() {
  const kokoroTabs = await chrome.tabs.query({ url: '*://kokoroweb.app/*' });
  if (kokoroTabs[0]?.id) {
    await chrome.tabs.update(kokoroTabs[0].id, { active: true }).catch(() => {});
    return kokoroTabs[0].id;
  }
  await sendLog('Chưa thấy tab https://kokoroweb.app/, đang tự mở tab mới...', 'warn');
  const created = await chrome.tabs.create({ url: 'https://kokoroweb.app/', active: true });
  await waitForTabComplete(created.id, 20000);
  await sleep(1500);
  return created.id;
}

async function generateAudioOnKokoro(fullText) {
  const kokoroTabId = await getKokoroTabId();
  await chrome.tabs.update(kokoroTabId, { active: true }).catch(() => {});
  await sendLog('Đang gửi văn bản sang tab https://kokoroweb.app/ để tạo audio...');

  const beforeState = await execInTab(kokoroTabId, () => {
    const audios = Array.from(document.querySelectorAll('audio'));
    return {
      srcs: audios.map((a) => a.currentSrc || a.src || '').filter(Boolean),
      count: audios.length
    };
  });

  const clicked = await execInTab(
    kokoroTabId,
    (text) => {
      const textarea =
        document.querySelector('textarea') ||
        document.querySelector('div[contenteditable="true"]') ||
        document.querySelector('input[type="text"]');

      if (!textarea) return { ok: false, reason: 'Không tìm thấy ô nhập text trên kokoroweb.app' };

      textarea.focus();
      if (textarea.tagName === 'TEXTAREA' || textarea.tagName === 'INPUT') {
        const proto =
          textarea.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(textarea, text);
        else textarea.value = text;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }

      const buttons = Array.from(document.querySelectorAll('button')).filter(
        (b) => !b.disabled && b.offsetParent !== null
      );
      const genBtn =
        buttons.find((b) =>
          /generate|create|tạo|speak|synthesize|convert|submit/i.test(
            (b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim()
          )
        ) || document.querySelector('button[type="submit"]');

      if (!genBtn) return { ok: false, reason: 'Không tìm thấy nút Tạo / Generate trên kokoroweb.app' };

      setTimeout(() => genBtn.click(), 250);
      return { ok: true };
    },
    [fullText]
  );

  if (!clicked?.ok) {
    throw new Error(clicked?.reason || 'Không thể thao tác trên tab kokoroweb.app');
  }

  await sendLog('Đã bấm tạo audio trên kokoroweb.app, đang chờ audio mới...');

  const prevSrcs = beforeState?.srcs || [];
  const startWait = Date.now();
  let audioSrc = '';

  while (Date.now() - startWait < 150000) {
    if (state.stopRequested) return null;
    await sleep(1200);

    const check = await execInTab(
      kokoroTabId,
      (oldSrcs) => {
        const audios = Array.from(document.querySelectorAll('audio'));
        // Look for an <audio> with a new src that has loaded metadata (duration > 0)
        for (let i = audios.length - 1; i >= 0; i--) {
          const a = audios[i];
          const src = a.currentSrc || a.src || '';
          if (!src) continue;
          const isNew = !oldSrcs.includes(src);
          if (isNew && a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0) {
            return { ready: true, src, duration: a.duration };
          }
        }
        return { ready: false };
      },
      [prevSrcs]
    ).catch(() => null);

    if (check?.ready && check.src) {
      audioSrc = check.src;
      break;
    }
  }

  if (!audioSrc) {
    throw new Error('Hết thời gian chờ audio mới từ kokoroweb.app');
  }

  await sendLog('Đã có audio mới từ kokoroweb.app, đang tải về...');

  const downloaded = await execInTab(
    kokoroTabId,
    async (src) => {
      const res = await fetch(src);
      const blob = await res.blob();
      const audioEl = Array.from(document.querySelectorAll('audio')).find(
        (a) => (a.currentSrc || a.src) === src
      );
      const duration = audioEl?.duration || 0;
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      return { dataUrl, mimeType: blob.type || 'audio/wav', duration };
    },
    [audioSrc]
  );

  return downloaded;
}

function buildGeminiPrompt(keyword, articles) {
  const combined = articles
    .map((a, idx) => `--- TIN ${idx + 1}: ${a.title} ---\n${a.content}`)
    .join('\n\n')
    .slice(0, 14000);

  return [
    `Bạn là biên tập viên tin tức nóng (hot news). Hãy đọc kỹ và tổng hợp nội dung của CẢ ${articles.length} bài tin tức dưới đây về từ khóa "${keyword}" thành 1 bản tin hót, lôi cuốn, đầy đủ diễn biến quan trọng nhất.`,
    `Yêu cầu đầu ra:`,
    `1. "keyword": từ khóa chính ("${keyword}").`,
    `2. "title": 1 tiêu đề giật gân, thu hút, chuẩn tin nóng.`,
    `3. "hook": 1 câu hook mở đầu cực cuốn hút để giữ chân người xem trong 3 giây đầu tiên.`,
    `4. "srt": Kịch bản hoàn chỉnh (full script) tổng hợp cả ${articles.length} tin ở định dạng SRT, bắt đầu bằng câu hook, mỗi câu thoại là 1 block SRT riêng với timestamp liên tục (00:00:00,000 --> 00:00:04,000 ...).`,
    ``,
    `Trả về DUY NHẤT một JSON hợp lệ theo đúng cấu trúc sau (không thêm giải thích ngoài JSON):`,
    `{"hasContent": true, "keyword": "${keyword}", "title": "Tiêu đề tin hót...", "hook": "Câu hook mở đầu...", "srt": "1\\n00:00:00,000 --> 00:00:04,000\\nCâu hook...\\n\\n2\\n00:00:04,000 --> 00:00:08,000\\nCâu 2..."}`,
    `Nếu nội dung các bài viết không có thông tin hoặc không đủ để tổng hợp, hãy trả về DUY NHẤT JSON:`,
    `{"hasContent": false, "keyword": "${keyword}", "title": "", "hook": "", "srt": ""}`,
    ``,
    `NỘI DUNG ${articles.length} TIN TỨC:`,
    combined
  ].join('\n');
}

function parseGeminiResponseText(rawText, fallbackKeyword = '') {
  if (!rawText) return { hasContent: false, keyword: fallbackKeyword, title: '', hook: '', srt: '' };
  let cleaned = rawText.trim();

  // Try extracting JSON from markdown code block or raw text
  const jsonMatch = cleaned.match(/\{[\s\S]*"hasContent"[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        hasContent: Boolean(parsed.hasContent),
        keyword: typeof parsed.keyword === 'string' && parsed.keyword ? parsed.keyword : fallbackKeyword,
        title: typeof parsed.title === 'string' ? parsed.title : '',
        hook: typeof parsed.hook === 'string' ? parsed.hook : '',
        srt: typeof parsed.srt === 'string' ? parsed.srt : ''
      };
    } catch {
      // fall through to SRT check
    }
  }

  // Fallback: if Gemini output raw SRT directly
  if (cleaned.includes('-->')) {
    cleaned = cleaned.replace(/^```[a-z]*\n?/i, '').replace(/```$/i, '').trim();
    return { hasContent: true, keyword: fallbackKeyword, title: '', hook: '', srt: cleaned };
  }

  return { hasContent: false, keyword: fallbackKeyword, title: '', hook: '', srt: '' };
}

async function generateSrtWithGemini(tabId, keyword, articles) {
  const validArticles = (articles || []).filter(
    (a) =>
      a.content &&
      !a.content.startsWith('[Lỗi') &&
      !a.content.startsWith('(Không trích xuất được') &&
      a.content.trim().length > 100
  );

  const totalChars = validArticles.reduce((acc, a) => acc + a.content.length, 0);
  if (validArticles.length === 0 || totalChars < 150) {
    await sendLog(`Không có nội dung bài viết hợp lệ cho "${keyword}", trả JSON rỗng.`, 'warn');
    return { hasContent: false, srt: '' };
  }

  await sendLog(`Đang mở https://gemini.google.com/app để viết kịch bản SRT...`);
  await navigateTab(tabId, 'https://gemini.google.com/app', 30000);

  const inputSelector =
    'rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], .ql-editor[contenteditable="true"]';
  const hasInput = await waitForSelectorInTab(tabId, inputSelector, 20000);
  if (!hasInput) {
    await sendLog('Không tìm thấy ô nhập liệu Gemini (có thể chưa đăng nhập Gemini).', 'error');
    return { hasContent: false, srt: '' };
  }

  await sleep(800);

  const beforeCount = await execInTab(
    tabId,
    () => document.querySelectorAll('model-response, .model-response-text, message-content').length
  );

  const promptText = buildGeminiPrompt(keyword, validArticles);

  const sent = await execInTab(
    tabId,
    (prompt, sel) => {
      const box = document.querySelector(sel);
      if (!box) return false;
      box.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, prompt);
      box.dispatchEvent(new Event('input', { bubbles: true }));

      setTimeout(() => {
        const sendBtn =
          document.querySelector('button[aria-label*="Send"]') ||
          document.querySelector('button[aria-label*="Gửi"]') ||
          document.querySelector('button.send-button');
        if (sendBtn && !sendBtn.disabled) {
          sendBtn.click();
        } else {
          box.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
          );
        }
      }, 300);
      return true;
    },
    [promptText, inputSelector]
  );

  if (!sent) {
    await sendLog('Không thể gửi prompt tới Gemini.', 'error');
    return { hasContent: false, srt: '' };
  }

  await sendLog('Đã gửi nội dung sang Gemini, đang chờ viết kịch bản SRT...');

  // Wait for Gemini response to appear and stabilize
  let lastText = '';
  let stableChecks = 0;
  const startWait = Date.now();

  while (Date.now() - startWait < 90000) {
    if (state.stopRequested) break;
    await sleep(1500);

    const status = await execInTab(
      tabId,
      (prevCount) => {
        const responses = Array.from(
          document.querySelectorAll('model-response, .model-response-text, message-content')
        );
        if (responses.length <= prevCount) {
          return { ready: false, text: '', generating: true };
        }
        const latest = responses[responses.length - 1];
        const stopBtn = document.querySelector(
          'button[aria-label*="Stop"], button[aria-label*="Dừng"]'
        );
        return {
          ready: true,
          text: (latest.innerText || latest.textContent || '').trim(),
          generating: Boolean(stopBtn)
        };
      },
      [beforeCount || 0]
    ).catch(() => null);

    if (status?.ready && status.text) {
      if (status.text === lastText && !status.generating) {
        stableChecks++;
        if (stableChecks >= 2) {
          return parseGeminiResponseText(status.text, keyword);
        }
      } else {
        lastText = status.text;
        stableChecks = 0;
      }
    }
  }

  if (lastText) {
    return parseGeminiResponseText(lastText, keyword);
  }
  return { hasContent: false, keyword, title: '', hook: '', srt: '' };
}

async function runScraper({ customItems = null } = {}) {
  if (state.isRunning) return;
  state.isRunning = true;
  state.stopRequested = false;

  // Keep MV3 service worker awake while scraping
  const keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 15000);

  try {
    const cfgRes = await fetch(`${SERVER_URL}/api/config`);
    const cfg = await cfgRes.json();
    state.config = cfg;

    const trendsUrl = cfg.trendsUrl || 'https://trends.google.com.vn/trending?geo=US';
    const maxArticles = Number(cfg.maxArticles) || 5;
    const maxImages = Number(cfg.maxImages) || 40;
    const maxKeywords = cfg.maxKeywords === undefined || cfg.maxKeywords === null ? 10 : Number(cfg.maxKeywords) || 0;
    const actionDelayMs = Math.max(0, Number(cfg.actionDelaySec ?? 1) * 1000);
    const delayAction = () => (actionDelayMs > 0 ? sleep(actionDelayMs) : Promise.resolve());

    let tabId = await getWorkingTabId();
    await sendLog('=== BẮT ĐẦU CÀO QUA EXTENSION (TRÊN TAB HIỆN TẠI) ===');

    const isAutoLoop = !customItems;

    while (!state.stopRequested) {
      let stoppedDueToFullStock = false;

      if (isAutoLoop) {
        let stockStatus = await fetchStockStatus();
        let loggedFullStock = false;
        while (stockStatus.isFull && !state.stopRequested) {
          await sendProgress({
            currentIndex: 0,
            total: 1,
            keyword: '',
            status: 'waiting',
            waitLabel: `Kho đủ (${stockStatus.unpostedCount}/${stockStatus.maxStockVideos}) - kiểm tra lại sau 30s`,
            waitUntil: Date.now() + STOCK_CHECK_INTERVAL_MS
          });
          if (!loggedFullStock) {
            await sendLog(
              `Kho đã đủ ${stockStatus.unpostedCount}/${stockStatus.maxStockVideos} video chưa post. Hệ thống sẽ kiểm tra kho mỗi 30 giây...`,
              'info'
            );
            loggedFullStock = true;
          }
          const shouldContinue = await sleepWithStop(STOCK_CHECK_INTERVAL_MS);
          if (!shouldContinue || state.stopRequested) break;
          stockStatus = await fetchStockStatus();
        }
        if (state.stopRequested) break;
        if (stockStatus.maxStockVideos > 0) {
          await sendLog(
            `Kho hiện có ${stockStatus.unpostedCount}/${stockStatus.maxStockVideos} video (thiếu ${stockStatus.missingCount}). Đang vào trang từ khóa để cập nhật từ khóa mới...`,
            'info'
          );
        }
      }

      let targetItems = customItems;

      if (!targetItems) {
        const curTab = await chrome.tabs.get(tabId).catch(() => null);
        if (!curTab) {
          tabId = await getWorkingTabId();
        }
        await sendLog(`Đang mở trang: ${trendsUrl}`);
        await navigateTab(tabId, trendsUrl, 30000);
        await waitForSelectorInTab(tabId, 'table tbody tr', 20000);
        await sleep(1200);

        const list = await execInTab(tabId, () => {
          const rows = Array.from(document.querySelectorAll('table tbody tr'));
          const results = [];
          let idx = 0;
          for (const tr of rows) {
            const tds = tr.querySelectorAll('td');
            if (!tds || tds.length < 2) continue;
            const titleEl = tr.querySelector('.mZ3RIc') || tr.querySelector('[class*="title"]') || tds[1];
            const rawText = (titleEl?.innerText || titleEl?.textContent || '').trim();
            const keyword = rawText.split('\n')[0].trim();
            if (!keyword) continue;
            const volumeEl = tds[2] || tr.querySelector('.lqv0Cb');
            const volume = (volumeEl?.innerText || '').split('\n')[0].trim();
            results.push({ index: idx, keyword, volume });
            idx++;
          }
          return results;
        });

        if (!list || list.length === 0) {
          if (isAutoLoop) {
            await sendLog('Không lấy được danh sách từ khóa từ Google Trends, sẽ thử lại sau 4 tiếng.', 'warn');
            targetItems = [];
          } else {
            throw new Error('Không lấy được danh sách từ khóa từ Google Trends.');
          }
        } else {
          await sendLog(`Đã lấy được ${list.length} từ khóa xu hướng.`);

          // 1. Deduplicate by keyword (keep highest volume) and sort descending by search volume
          const uniqueMap = new Map();
          for (const row of list) {
            const norm = row.keyword.trim().toLowerCase();
            const volNum = parseSearchVolume(row.volume);
            const existing = uniqueMap.get(norm);
            if (!existing || volNum > existing.volumeNum) {
              uniqueMap.set(norm, { ...row, volumeNum: volNum });
            }
          }
          const sortedList = Array.from(uniqueMap.values()).sort((a, b) => b.volumeNum - a.volumeNum);

          // 2. Filter out keywords that already have a video / within dedup days
          const newItems = [];
          const doneKeywords = [];
          for (const candidate of sortedList) {
            try {
              const checkRes = await apiPost('/api/check-keyword-done', { keyword: candidate.keyword });
              if (!checkRes?.done) {
                newItems.push(candidate);
              } else {
                doneKeywords.push(candidate.keyword);
              }
            } catch {
              newItems.push(candidate);
            }
          }

          // 3. Apply maxKeywords (default 10) AFTER removing duplicates
          const targetNewItems = maxKeywords > 0 ? newItems.slice(0, maxKeywords) : newItems;

          await apiPost('/api/trends-list', {
            items: sortedList,
            selected: targetNewItems.map((i) => i.keyword),
            doneKeywords
          });

          targetItems = targetNewItems;
          if (targetNewItems.length === 0) {
            await sendLog('Không có từ khóa mới nào cần làm (tất cả đã có video).', 'info');
          } else {
            await sendLog(
              `Đã lọc trùng (${doneKeywords.length} đã làm) & sắp xếp theo Search Volume: chọn ${targetNewItems.length}/${newItems.length} từ khóa mới ưu tiên cao nhất.`,
              'info'
            );
          }
        }
      }

      for (let k = 0; k < targetItems.length; k++) {
      if (state.stopRequested) {
        await sendLog('Đã dừng theo yêu cầu.', 'warn');
        break;
      }

      if (isAutoLoop) {
        const currentStock = await fetchStockStatus();
        if (currentStock.isFull) {
          await sendLog(
            `Kho đã đạt tối đa ${currentStock.unpostedCount}/${currentStock.maxStockVideos} video. Tạm dừng tạo thêm và chuyển sang kiểm tra kho mỗi 30 giây.`,
            'info'
          );
          stoppedDueToFullStock = true;
          break;
        }
      }

      const item = targetItems[k];
      await sendProgress({
        currentIndex: k,
        total: targetItems.length,
        keyword: item.keyword,
        status: 'running'
      });
      await sendLog(`--- [${k + 1}/${targetItems.length}] Từ khóa: "${item.keyword}" ---`);

      // Skip keyword if its video has already been created
      try {
        const checkRes = await apiPost('/api/check-keyword-done', { keyword: item.keyword });
        if (checkRes?.done) {
          await sendLog(`Bỏ qua "${item.keyword}" (${checkRes.reason}).`, 'info');
          continue;
        }
      } catch {
        // ignore check error and proceed
      }

      // 1. Ensure we are on Google Trends page and click the keyword row
      let currentTab = await chrome.tabs.get(tabId).catch(() => null);
      if (!currentTab) {
        tabId = await getWorkingTabId();
        currentTab = await chrome.tabs.get(tabId).catch(() => null);
      }
      if (!currentTab?.url || !currentTab.url.includes('trends.google.')) {
        await navigateTab(tabId, trendsUrl, 30000);
        await waitForSelectorInTab(tabId, 'table tbody tr', 20000);
        await sleep(900);
      }

      const clicked = await execInTab(
        tabId,
        (kw) => {
          const rows = Array.from(document.querySelectorAll('table tbody tr'));
          const row = rows.find((tr) => (tr.innerText || '').includes(kw));
          if (!row) return false;
          row.scrollIntoView({ block: 'center', behavior: 'instant' });
          row.click();
          return true;
        },
        [item.keyword]
      );

      if (!clicked) {
        await sendLog(`Không tìm thấy dòng "${item.keyword}", bỏ qua.`, 'warn');
        continue;
      }

      // Wait for Trend breakdown panel & "Search it" button to appear
      await waitForSelectorInTab(
        tabId,
        'button[aria-label="Search it"], button[jsname="VRpb4e"], [role="link"][aria-label="Search it"]',
        6000
      );
      await sleep(500);
      await delayAction();

      // Click "Search it" / "Tìm nội dung này" button from the keyword panel (no href extraction)
      const beforeTabs = await chrome.tabs.query({});
      const beforeTabIds = new Set(beforeTabs.map((t) => t.id));
      const prevTabInfo = await chrome.tabs.get(tabId);
      const prevTabUrl = prevTabInfo?.url || '';

      const clickedSearchIt = await execInTab(tabId, () => {
        const isVisible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const directCandidates = Array.from(
          document.querySelectorAll(
            'button[aria-label="Search it"], [role="link"][aria-label="Search it"], button[jsname="VRpb4e"]'
          )
        );
        let targetEl = directCandidates.find(isVisible) || directCandidates[0] || null;

        if (!targetEl) {
          const allClickables = Array.from(document.querySelectorAll('a, button, [role="link"]'));
          for (const el of allClickables) {
            if (!isVisible(el)) continue;
            const label = (el.getAttribute('aria-label') || '').trim().toLowerCase();
            const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
            if (
              label === 'search it' ||
              txt.includes('search it') ||
              txt.includes('tìm nội dung này') ||
              txt.includes('search this') ||
              txt.includes('search on google')
            ) {
              targetEl = el;
              break;
            }
          }
        }

        if (!targetEl) return false;

        targetEl.scrollIntoView({ block: 'center', behavior: 'instant' });
        targetEl.focus();
        targetEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window }));
        targetEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        targetEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: window }));
        targetEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
        targetEl.click();
        return true;
      });

      let activeTabId = tabId;
      let navigatedToSearch = false;

      if (clickedSearchIt) {
        await sendLog(`Đã click nút "Search it" cho "${item.keyword}", đang chờ trang kết quả...`);
        const waitStart = Date.now();
        while (Date.now() - waitStart < 12000) {
          if (state.stopRequested) break;
          const nowTabs = await chrome.tabs.query({});
          const newTab = nowTabs.find((t) => !beforeTabIds.has(t.id));
          if (newTab) {
            activeTabId = newTab.id;
            navigatedToSearch = true;
            await chrome.tabs.update(activeTabId, { active: true }).catch(() => {});
            await waitForTabComplete(activeTabId, 15000);
            break;
          }
          const curTab = await chrome.tabs.get(tabId);
          if (curTab?.url && curTab.url !== prevTabUrl && !curTab.url.includes('trends.google.')) {
            navigatedToSearch = true;
            await waitForTabComplete(tabId, 15000);
            break;
          }
          await sleep(300);
        }
      }

      try {
        if (!navigatedToSearch) {
          await sendLog(
            `Không mở được trang từ nút "Search it" cho "${item.keyword}" (clicked=${Boolean(clickedSearchIt)}), dùng link tìm kiếm dự phòng.`,
            'warn'
          );
          const fallbackUrl = `https://www.google.com/search?q=${encodeURIComponent(item.keyword)}&gl=us`;
          await navigateTab(activeTabId, fallbackUrl, 25000);
        }

        // 2. Switch to Tin tức (News) tab on the opened Google Search page
        await waitForSelectorInTab(activeTabId, '#search, #rso, [role="navigation"]', 8000);
        await sleep(500);

        const waitNewsNav = waitForTabComplete(activeTabId, 15000);
        const clickedNewsTab = await execInTab(activeTabId, () => {
          const links = Array.from(document.querySelectorAll('a[href]'));
          const nwsLink =
            links.find((a) => a.href.includes('tbm=nws')) ||
            links.find((a) => {
              const txt = (a.innerText || a.textContent || '').trim().toLowerCase();
              return txt === 'news' || txt === 'tin tức';
            });
          if (!nwsLink) return false;
          nwsLink.click();
          return true;
        });

        if (clickedNewsTab) {
          await waitNewsNav;
          await sleep(600);
        } else {
          const curSearchTab = await chrome.tabs.get(activeTabId);
          const newsUrlObj = new URL(
            withUSRegion(
              curSearchTab?.url || `https://www.google.com/search?q=${encodeURIComponent(item.keyword)}`
            )
          );
          newsUrlObj.searchParams.set('tbm', 'nws');
          await navigateTab(activeTabId, newsUrlObj.toString(), 25000);
        }

        const newsTabInfo = await chrome.tabs.get(activeTabId);
        const newsListUrl = newsTabInfo?.url || '';
        await sendLog(`Đang mở Google Tin tức: ${newsListUrl}`);

        let newsCards = [];
        for (let attempt = 0; attempt <= MAX_NEWS_RETRIES; attempt++) {
          if (state.stopRequested) break;

          if (attempt > 0) {
            await sendLog(
              `Tìm thấy 0 bài viết trong phần Tin tức cho "${item.keyword}". Chờ 3 phút rồi thử lại (lần ${attempt}/${MAX_NEWS_RETRIES})...`,
              'warn'
            );
            await sendProgress({
              currentIndex: k,
              total: targetItems.length,
              keyword: item.keyword,
              status: 'waiting',
              waitLabel: `Chờ thử lại Google Tin tức (${attempt}/${MAX_NEWS_RETRIES})`,
              waitUntil: Date.now() + NEWS_RETRY_DELAY_MS
            });
            const shouldContinue = await sleepWithStop(NEWS_RETRY_DELAY_MS);
            if (!shouldContinue) break;
            await sendProgress({
              currentIndex: k,
              total: targetItems.length,
              keyword: item.keyword,
              status: 'running',
              waitLabel: '',
              waitUntil: 0
            });
            await sendLog(`Thử lại mở Google Tin tức (lần ${attempt}/${MAX_NEWS_RETRIES}): ${newsListUrl}`);
          }

          newsCards = (await fetchGoogleNewsCards(activeTabId, newsListUrl, maxArticles, attempt === 0)) || [];
          if (newsCards.length > 0) {
            await sendLog(`Tìm thấy ${newsCards.length} bài viết trong phần Tin tức.`);
            break;
          }
        }

        if (state.stopRequested) {
          await sendLog('Đã dừng theo yêu cầu.', 'warn');
          break;
        }

        if (!newsCards || newsCards.length === 0) {
          await sendLog(
            `Lỗi: Không tìm thấy bài viết nào cho "${item.keyword}" sau ${MAX_NEWS_RETRIES} lần thử lại. Chuyển sang tin tiếp theo.`,
            'error'
          );
          continue;
        }

        // 3. Scrape each of the 5 articles one by one
        const savedArticlesMeta = [];
        for (let i = 0; i < (newsCards?.length || 0); i++) {
          if (state.stopRequested) break;
          await delayAction();
          const art = newsCards[i];
          await sendLog(`Đang mở bài ${i + 1}/${newsCards.length}: ${art.title}`);

          await navigateTab(activeTabId, art.url, 18000);
          // Wait for /goto?url= redirect if art.url was a Google goto link
          for (let w = 0; w < 10; w++) {
            const tInfo = await chrome.tabs.get(activeTabId);
            if (tInfo.url && !tInfo.url.includes('google.com/goto')) break;
            await sleep(500);
          }
          await sleep(700);

          const finalTab = await chrome.tabs.get(activeTabId);
          const extracted = await execInTab(activeTabId, () => {
            const pageTitle = document.title || '';
            const extractFromRoot = (rootEl) => {
              if (!rootEl) return '';
              const clone = rootEl.cloneNode(true);
              const noise = [
                'script', 'style', 'noscript', 'svg', 'iframe',
                'nav', 'footer', 'aside', 'form', 'button',
                '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
                '[aria-hidden="true"]', '.advertisement', '.ad-container', '.social-share', '.comments'
              ];
              for (const sel of noise) {
                clone.querySelectorAll(sel).forEach((el) => el.remove());
              }
              const lines = [];
              const seenLines = new Set();
              const blocks = clone.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre');
              for (const el of blocks) {
                const tag = el.tagName.toLowerCase();
                if (tag === 'p' && el.closest('li, blockquote')) continue;
                const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (!text || text.length < 3 || seenLines.has(text)) continue;
                seenLines.add(text);
                if (tag === 'h1') lines.push(`# ${text}`);
                else if (tag === 'h2') lines.push(`\n## ${text}`);
                else if (tag === 'h3' || tag === 'h4') lines.push(`\n### ${text}`);
                else if (tag === 'li') lines.push(`- ${text}`);
                else if (tag === 'blockquote') lines.push(`> ${text}`);
                else if (tag === 'pre') lines.push(`\n\`\`\`\n${text}\n\`\`\`\n`);
                else lines.push(text);
              }
              return lines.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
            };

            const root =
              document.querySelector('article') ||
              document.querySelector('[role="main"]') ||
              document.querySelector('main') ||
              document.body;

            let content = extractFromRoot(root);
            if (content.length < 150 && root !== document.body) {
              content = extractFromRoot(document.body);
            }
            if (content.length < 120 && document.body) {
              content = (document.body.innerText || '')
                .split('\n')
                .map((l) => l.trim())
                .filter((l) => l.length > 25)
                .join('\n\n');
            }
            return { title: pageTitle, content };
          }).catch(() => ({ title: art.title, content: '(Không trích xuất được nội dung)' }));

          const articlePayload = {
            title: extracted?.title || art.title,
            meta: art.meta || '',
            url: finalTab.url || art.url,
            content: extracted?.content || '(Không trích xuất được nội dung)'
          };
          savedArticlesMeta.push(articlePayload);

          await apiPost('/api/save-article', {
            keyword: item.keyword,
            volume: item.volume || '',
            index: i + 1,
            article: articlePayload,
            allArticles: savedArticlesMeta
          });
        }

        if (state.stopRequested) break;

        // 4. Call Electron Gemini API endpoint first to generate SRT + per-scene imageQuery
        let scriptRes = null;
        try {
          scriptRes = await apiPost('/api/generate-script', {
            folderKeyword: item.keyword,
            keyword: item.keyword,
            articles: savedArticlesMeta
          });
        } catch (apiErr) {
          await sendLog(`Lỗi gọi Gemini API "${item.keyword}": ${apiErr.message}`, 'error');
        }

        if (state.stopRequested) break;

        // 5. Search & download a relevant (>500x500, unique) image for EACH scene using its imageQuery
        if (scriptRes?.hasContent && Array.isArray(scriptRes?.scenes) && scriptRes.scenes.length > 0) {
          const scenes = scriptRes.scenes;
          let savedImagesCount = 0;

          for (let s = 0; s < scenes.length; s++) {
            if (state.stopRequested) break;
            await delayAction();
            const scene = scenes[s];
            const query = scene.imageQuery || item.keyword;
            await sendLog(`Tìm ảnh phân đoạn ${s + 1}/${scenes.length}: "${query}"`);
            const imgRes = await findAndSaveSceneImage({
              tabId: activeTabId,
              keyword: item.keyword,
              scene,
              scenePos: s + 1,
              totalScenes: scenes.length,
              itemIndex: k,
              totalItems: targetItems.length
            });
            if (imgRes?.tabId) activeTabId = imgRes.tabId;
            if (imgRes?.saved) savedImagesCount++;
          }

          if (state.stopRequested) break;

          // 6. Generate TTS audio per segment (KokoroWeb default OR Gemini 3.8 Flash TTS), then render 1080x1920 video
          let latestCfg = cfg;
          try {
            const latestRes = await fetch(`${SERVER_URL}/api/config`);
            if (latestRes.ok) latestCfg = await latestRes.json();
          } catch {
            // fallback to initial cfg
          }

          const voiceMode = latestCfg.voiceMode || 'kokoro';
          let chosenGeminiVoice = 'Kore';
          if (voiceMode === 'gemini-tts') {
            const voicePool =
              Array.isArray(latestCfg.geminiTtsVoices) && latestCfg.geminiTtsVoices.length > 0
                ? latestCfg.geminiTtsVoices
                : ['Kore'];
            chosenGeminiVoice = voicePool[Math.floor(Math.random() * voicePool.length)];
            await sendLog(
              `Chế độ giọng: Gemini TTS (${latestCfg.geminiTtsModel || 'gemini-3.8-flash-tts'}) | Giọng random: ${chosenGeminiVoice}${latestCfg.geminiTtsStyle ? ` | Kiểu: ${latestCfg.geminiTtsStyle}` : ''}`
            );
          }

          for (let s = 0; s < scenes.length; s++) {
            if (state.stopRequested) break;
            await delayAction();
            const scene = scenes[s];
            await sendLog(`Đang tạo audio phân đoạn ${s + 1}/${scenes.length}: "${scene.text.slice(0, 45)}..."`);
            try {
              if (voiceMode === 'gemini-tts') {
                await apiPost('/api/generate-segment-tts', {
                  folderKeyword: item.keyword,
                  keyword: item.keyword,
                  sceneIndex: scene.index,
                  text: scene.text,
                  voiceName: chosenGeminiVoice,
                  style: latestCfg.geminiTtsStyle || ''
                });
              } else {
                const audioResult = await generateAudioOnKokoro(scene.text);
                if (audioResult?.dataUrl) {
                  await apiPost('/api/save-segment-audio', {
                    folderKeyword: item.keyword,
                    keyword: item.keyword,
                    sceneIndex: scene.index,
                    audioDataUrl: audioResult.dataUrl,
                    mimeType: audioResult.mimeType || '',
                    durationSec: audioResult.duration || 0
                  });
                }
              }
            } catch (ttsErr) {
              await sendLog(`Lỗi tạo audio phân đoạn ${s + 1}: ${ttsErr.message}`, 'warn');
            }
          }

          if (state.stopRequested) break;

          try {
            await apiPost('/api/save-audio-and-render', {
              folderKeyword: item.keyword,
              keyword: item.keyword,
              articlesSaved: savedArticlesMeta.length,
              imagesSaved: savedImagesCount
            });
          } catch (renderErr) {
            await sendLog(`Lỗi ghép video "${item.keyword}": ${renderErr.message}`, 'error');
          }
        }
      } finally {
        if (activeTabId && activeTabId !== tabId) {
          await chrome.tabs.remove(activeTabId).catch(() => {});
        }
      }
    }

      if (!isAutoLoop || state.stopRequested) {
        break;
      }

      if (stoppedDueToFullStock || (await fetchStockStatus()).isFull) {
        continue;
      }

      await sendProgress({
        currentIndex: targetItems.length,
        total: Math.max(targetItems.length, 1),
        keyword: '',
        status: 'waiting',
        waitLabel: 'Chờ kiểm tra lại Google Trends',
        waitUntil: Date.now() + TRENDS_RECHECK_DELAY_MS
      });
      await sendLog('Đã hoàn tất lượt hiện tại. Giữ kết nối và chờ 4 tiếng để kiểm tra từ khóa mới trên Google Trends...');

      // Wait 4 hours in 30-minute log intervals while keeping stop check responsive
      const chunkMs = 30 * 60 * 1000;
      let remainingMs = TRENDS_RECHECK_DELAY_MS;
      while (remainingMs > 0 && !state.stopRequested) {
        const stepMs = Math.min(chunkMs, remainingMs);
        const shouldContinue = await sleepWithStop(stepMs);
        if (!shouldContinue) break;
        remainingMs -= stepMs;
        if (remainingMs > 0) {
          const minsLeft = Math.round(remainingMs / 60000);
          await sendLog(`Đang giữ kết nối... Còn ${minsLeft} phút nữa sẽ kiểm tra lại Google Trends.`);
        }
      }
    }

    await sendProgress({
      currentIndex: 1,
      total: 1,
      keyword: '',
      status: 'done'
    });
    await sendLog('=== HOÀN TẤT QUÁ TRÌNH CÀO BẰNG EXTENSION ===');
  } catch (err) {
    await sendLog(`Lỗi Extension: ${err.message}`, 'error');
  } finally {
    clearInterval(keepAliveTimer);
    state.isRunning = false;
    state.stopRequested = false;
  }
}

async function pollElectron() {
  try {
    const res = await fetch(`${SERVER_URL}/api/poll`);
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    state.electronConnected = true;

    if (data.command === 'START_AUTO') {
      if (state.isRunning) {
        await sendLog('Extension đang bận (isRunning=true), bỏ qua lệnh START_AUTO.', 'warn');
      } else {
        runScraper();
      }
    } else if (data.command === 'START_SELECTED') {
      if (state.isRunning) {
        await sendLog('Extension đang bận (isRunning=true), bỏ qua lệnh START_SELECTED.', 'warn');
      } else {
        runScraper({ customItems: data.items || [] });
      }
    } else if (data.command === 'STOP') {
      state.stopRequested = true;
    }
  } catch {
    state.electronConnected = false;
  }
}

setInterval(pollElectron, 1200);
pollElectron();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'GET_STATE') {
    sendResponse(state);
  } else if (msg.type === 'START_AUTO') {
    runScraper();
    sendResponse({ ok: true });
  } else if (msg.type === 'STOP_AUTO') {
    state.stopRequested = true;
    sendResponse({ ok: true });
  }
  return true;
});
