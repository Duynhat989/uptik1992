<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue';

const CONFIG_STORAGE_KEY = 'vidnews_config_v1';
const isConfigLoaded = ref(false);

const config = ref({
  trendsUrl: 'https://trends.google.com.vn/trending?geo=US',
  baseDataDir: '',
  dateFolder: 'day_20_01_2027',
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
});

const GEMINI_TTS_STYLE_PRESETS = [
  { label: 'Bản tin thời sự chuyên nghiệp', value: 'Bản tin thời sự chuyên nghiệp, rõ ràng, truyền cảm' },
  { label: 'Năng động, cuốn hút (Shorts/TikTok)', value: 'Năng động, hào hứng, nhịp độ nhanh cuốn hút người xem' },
  { label: 'Kể chuyện tự nhiên, có điểm nhấn', value: 'Kể chuyện cuốn hút, nhịp điệu tự nhiên, có điểm nhấn cảm xúc' },
  { label: 'Trầm ấm, nghiêm túc, sâu lắng', value: 'Giọng trầm ấm, điềm tĩnh, nghiêm túc và đáng tin cậy' },
  { label: 'Podcast trò chuyện thân thiện', value: 'Tự nhiên, thân thiện như đang trò chuyện podcast' },
  { label: 'Mặc định (không ép kiểu)', value: '' }
];

const GEMINI_TTS_VOICES = [
  { id: 'Kore', desc: 'Nữ - Rõ ràng' },
  { id: 'Puck', desc: 'Nam - Hoạt bát' },
  { id: 'Charon', desc: 'Nam - Trầm ấm' },
  { id: 'Zephyr', desc: 'Nữ - Tươi sáng' },
  { id: 'Aoede', desc: 'Nữ - Tự nhiên' },
  { id: 'Fenrir', desc: 'Nam - Mạnh mẽ' },
  { id: 'Leda', desc: 'Nữ - Nhẹ nhàng' },
  { id: 'Orus', desc: 'Nam - Chững chạc' },
  { id: 'Callirrhoe', desc: 'Nữ - Thoải mái' },
  { id: 'Autonoe', desc: 'Nữ - Sáng' },
  { id: 'Enceladus', desc: 'Nam - Ấm áp' },
  { id: 'Iapetus', desc: 'Nam - Rõ nét' },
  { id: 'Umbriel', desc: 'Nam - Điềm tĩnh' },
  { id: 'Algieba', desc: 'Nam - Mượt mà' },
  { id: 'Despina', desc: 'Nữ - Mượt mà' },
  { id: 'Erinome', desc: 'Nữ - Sắc nét' },
  { id: 'Algenib', desc: 'Nam - Khàn nhẹ' },
  { id: 'Rasalgethi', desc: 'Nam - Tin tức' },
  { id: 'Laomedeia', desc: 'Nữ - Sôi nổi' },
  { id: 'Achernar', desc: 'Nữ - Mềm mại' },
  { id: 'Alnilam', desc: 'Nam - Chắc chắn' },
  { id: 'Schedar', desc: 'Nam - Đều đặn' },
  { id: 'Gacrux', desc: 'Nữ - Trưởng thành' },
  { id: 'Pulcherrima', desc: 'Nữ - Nổi bật' },
  { id: 'Achird', desc: 'Nam - Thân thiện' },
  { id: 'Zubenelgenubi', desc: 'Nam - Đời thường' },
  { id: 'Vindemiatrix', desc: 'Nữ - Dịu dàng' },
  { id: 'Sadachbia', desc: 'Nam - Sống động' },
  { id: 'Sadaltage', desc: 'Nam - Tự tin' },
  { id: 'Sulafat', desc: 'Nữ - Ấm áp' }
];

function toggleGeminiVoice(voiceId) {
  const current = Array.isArray(config.value.geminiTtsVoices) ? [...config.value.geminiTtsVoices] : [];
  const idx = current.indexOf(voiceId);
  if (idx >= 0) current.splice(idx, 1);
  else current.push(voiceId);
  config.value.geminiTtsVoices = current;
}

function selectAllGeminiVoices() {
  config.value.geminiTtsVoices = GEMINI_TTS_VOICES.map((v) => v.id);
}

function resetDefaultGeminiVoices() {
  config.value.geminiTtsVoices = ['Kore', 'Puck', 'Charon', 'Zephyr', 'Aoede'];
}

function clearGeminiVoices() {
  config.value.geminiTtsVoices = [];
}

const previewText = ref('Xin chào, đây là giọng đọc thử nghiệm cho bản tin video hôm nay.');
const previewLoadingId = ref('');
const previewPlayingId = ref('');
const previewError = ref('');
let previewAudioEl = null;

function stopPreviewAudio() {
  if (previewAudioEl) {
    try {
      previewAudioEl.pause();
      previewAudioEl.currentTime = 0;
    } catch {
      // ignore
    }
    previewAudioEl = null;
  }
  previewPlayingId.value = '';
}

async function previewGeminiVoice(voiceId) {
  previewError.value = '';
  if (previewPlayingId.value === voiceId) {
    stopPreviewAudio();
    return;
  }
  stopPreviewAudio();
  if (!window.electronAPI?.previewGeminiTts) {
    previewError.value = 'Chức năng nghe thử chỉ hoạt động trong ứng dụng Electron.';
    return;
  }

  const sampleText =
    String(previewText.value || '').trim() ||
    'Xin chào, đây là giọng đọc thử nghiệm cho bản tin video hôm nay.';

  previewLoadingId.value = voiceId;
  try {
    const res = await window.electronAPI.previewGeminiTts({
      text: sampleText,
      voiceName: voiceId,
      style: config.value.geminiTtsStyle || '',
      model: config.value.geminiTtsModel || 'gemini-3.8-flash-tts',
      apiKey: config.value.geminiApiKey || ''
    });

    if (!res?.ok || !res?.audioDataUrl) {
      previewError.value = res?.error || 'Không tạo được audio nghe thử.';
      return;
    }

    const audio = new Audio(res.audioDataUrl);
    previewAudioEl = audio;
    previewPlayingId.value = voiceId;
    audio.onended = () => {
      if (previewPlayingId.value === voiceId) {
        previewPlayingId.value = '';
      }
      previewAudioEl = null;
    };
    audio.onerror = () => {
      previewPlayingId.value = '';
      previewError.value = 'Không thể phát audio nghe thử.';
      previewAudioEl = null;
    };
    await audio.play();
  } catch (err) {
    previewError.value = err?.message || 'Lỗi nghe thử giọng đọc.';
    previewPlayingId.value = '';
  } finally {
    if (previewLoadingId.value === voiceId) {
      previewLoadingId.value = '';
    }
  }
}

function previewRandomGeminiVoice() {
  const pool =
    Array.isArray(config.value.geminiTtsVoices) && config.value.geminiTtsVoices.length > 0
      ? config.value.geminiTtsVoices
      : ['Kore'];
  const randomId = pool[Math.floor(Math.random() * pool.length)];
  previewGeminiVoice(randomId);
}

const extensionConnected = ref(false);
const extensionPath = ref('');
const isScraping = ref(false);
const showSettings = ref(false);
const showApiDocs = ref(false);
const apiPort = ref(1992);
const lanIps = ref([]);
const copiedKey = ref('');

const apiBaseUrl = computed(() => `http://${lanIps.value[0] || '127.0.0.1'}:${apiPort.value}`);

const activeTab = ref('scraper');
const videoFilter = ref('unposted');
const allVideos = ref([]);
const isLoadingVideos = ref(false);

const videoCounts = computed(() => {
  const total = allVideos.value.length;
  const posted = allVideos.value.filter((v) => v.posted).length;
  return { all: total, unposted: total - posted, posted };
});

const filteredVideos = computed(() => {
  if (videoFilter.value === 'posted') return allVideos.value.filter((v) => v.posted);
  if (videoFilter.value === 'unposted') return allVideos.value.filter((v) => !v.posted);
  return allVideos.value;
});

async function loadVideos() {
  if (!window.electronAPI?.listVideos) return;
  isLoadingVideos.value = true;
  try {
    allVideos.value = await window.electronAPI.listVideos('all');
  } catch {
    allVideos.value = [];
  } finally {
    isLoadingVideos.value = false;
  }
}

function switchMainTab(tab) {
  activeTab.value = tab;
  if (tab === 'videos') {
    loadVideos();
  }
}

const toPlain = (val) => JSON.parse(JSON.stringify(val));

async function copyText(key, text) {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = '';
    }, 1800);
  } catch {
    // ignore clipboard error
  }
}

const trendsList = ref([]);
const selectedKeywords = ref(new Set());
const doneKeywordsSet = ref(new Set());
const completedMap = ref({});
const logs = ref([]);
const logBodyRef = ref(null);
const progress = ref({
  currentIndex: 0,
  total: 0,
  keyword: '',
  status: 'idle',
  waitLabel: '',
  waitUntil: 0
});
const nowMs = ref(Date.now());
let countdownTimer = null;

const remainingCountdown = computed(() => {
  const diffSec = Math.max(0, Math.ceil(((progress.value.waitUntil || 0) - nowMs.value) / 1000));
  if (diffSec <= 0) return '';
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
});

const selectedCount = computed(() => selectedKeywords.value.size);
const allSelected = computed(
  () => trendsList.value.length > 0 && selectedKeywords.value.size === trendsList.value.length
);

let unsubLog = null;
let unsubProgress = null;
let unsubItemDone = null;
let unsubTrendsLoaded = null;
let unsubExtensionStatus = null;

function appendLog(entry) {
  logs.value.push(entry);
  if (logs.value.length > 400) {
    logs.value.shift();
  }
  nextTick(() => {
    if (logBodyRef.value) {
      logBodyRef.value.scrollTop = logBodyRef.value.scrollHeight;
    }
  });
}

onMounted(async () => {
  if (window.electronAPI) {
    const defaults = await window.electronAPI.getDefaults();
    let saved = {};
    try {
      const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
      if (raw) {
        saved = JSON.parse(raw);
        if (saved.geminiModel === 'gemini-2.5-flash') {
          saved.geminiModel = defaults.geminiModel;
        }
        if (/^day_\d{2}_\d{2}_\d{4}$/.test(saved.dateFolder || '')) {
          saved.dateFolder = defaults.dateFolder;
        }
      }
    } catch {
      saved = {};
    }

    const { apiPort: defPort, lanIps: defLanIps, ...restDefaults } = defaults;
    config.value = {
      ...config.value,
      ...restDefaults,
      ...saved,
      baseDataDir: defaults.baseDataDir
    };
    isConfigLoaded.value = true;
    apiPort.value = defPort || 1992;
    lanIps.value = Array.isArray(defLanIps) ? defLanIps : [];
    loadVideos();

    unsubLog = window.electronAPI.onLog((entry) => appendLog(entry));
    unsubProgress = window.electronAPI.onProgress((p) => {
      progress.value = p;
      if (p.status === 'done') {
        isScraping.value = false;
      }
    });
    unsubItemDone = window.electronAPI.onItemDone((res) => {
      completedMap.value = {
        ...completedMap.value,
        [res.keyword]: res
      };
      loadVideos();
    });
    unsubTrendsLoaded = window.electronAPI.onTrendsListLoaded(({ items, selected, doneKeywords }) => {
      trendsList.value = items || [];
      selectedKeywords.value = new Set(selected || []);
      doneKeywordsSet.value = new Set(doneKeywords || []);
    });
    unsubExtensionStatus = window.electronAPI.onExtensionStatus((st) => {
      extensionConnected.value = !!st.connected;
    });

    const extStatus = await window.electronAPI.getExtensionStatus();
    extensionConnected.value = !!extStatus.connected;
    extensionPath.value = extStatus.extensionPath || '';
    await window.electronAPI.updateExtensionConfig(toPlain(config.value));
  }
  countdownTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  stopPreviewAudio();
  if (countdownTimer) clearInterval(countdownTimer);
  unsubLog?.();
  unsubProgress?.();
  unsubItemDone?.();
  unsubTrendsLoaded?.();
  unsubExtensionStatus?.();
});

watch(
  config,
  (val) => {
    if (!isConfigLoaded.value) return;
    try {
      const toSave = {
        trendsUrl: val.trendsUrl,
        dateFolder: val.dateFolder,
        maxArticles: val.maxArticles,
        maxImages: val.maxImages,
        maxKeywords: val.maxKeywords,
        maxStockVideos: val.maxStockVideos,
        keywordDedupDays: val.keywordDedupDays,
        geminiApiKey: val.geminiApiKey,
        geminiModel: val.geminiModel,
        voiceMode: val.voiceMode,
        geminiTtsModel: val.geminiTtsModel,
        geminiTtsStyle: val.geminiTtsStyle,
        geminiTtsVoices: Array.isArray(val.geminiTtsVoices) ? [...val.geminiTtsVoices] : ['Kore'],
        videoLanguage: val.videoLanguage,
        ffmpegPath: val.ffmpegPath,
        videoWidth: val.videoWidth,
        videoHeight: val.videoHeight,
        scenePauseSec: val.scenePauseSec,
        actionDelaySec: val.actionDelaySec,
        bgMusicVolumePercent: val.bgMusicVolumePercent,
        autoRenderVideo: val.autoRenderVideo
      };
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(toSave));
      window.electronAPI?.updateExtensionConfig(toPlain(val));
    } catch {
      // ignore storage errors
    }
  },
  { deep: true }
);

function isRunningKeyword(kw) {
  return (
    (progress.value.status === 'running' || progress.value.status === 'waiting') &&
    progress.value.keyword === kw
  );
}

function isDuplicateKeyword(kw) {
  if (doneKeywordsSet.value.has(kw)) return true;
  if (completedMap.value[kw]?.videoPath) return true;
  const norm = String(kw || '').trim().toLowerCase();
  const dedupDays = Math.max(1, Number(config.value.keywordDedupDays) || 3);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return allVideos.value.some((v) => {
    if (String(v.keyword || '').trim().toLowerCase() !== norm) return false;
    const m = String(v.dayFolder || '').match(/(\d{2})_(\d{2})_(\d{4})$/);
    if (!m) return false;
    const dt = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    dt.setHours(0, 0, 0, 0);
    const diff = Math.round((today.getTime() - dt.getTime()) / (24 * 60 * 60 * 1000));
    return diff >= 0 && diff < dedupDays;
  });
}

function toggleSelect(keyword) {
  const next = new Set(selectedKeywords.value);
  if (next.has(keyword)) {
    next.delete(keyword);
  } else {
    next.add(keyword);
  }
  selectedKeywords.value = next;
}

function toggleSelectAll() {
  if (allSelected.value) {
    selectedKeywords.value = new Set();
  } else {
    selectedKeywords.value = new Set(trendsList.value.map((i) => i.keyword));
  }
}

async function handleRunAutoAll() {
  isScraping.value = true;
  completedMap.value = {};
  try {
    const res = await window.electronAPI.runExtensionAuto(toPlain(config.value));
    if (!res?.ok) {
      isScraping.value = false;
      appendLog({
        time: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
        level: 'error',
        text: res?.error || 'Không thể chạy Extension.'
      });
    }
  } catch (err) {
    isScraping.value = false;
    appendLog({
      time: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
      level: 'error',
      text: `Lỗi gọi runExtensionAuto: ${err?.message || err}`
    });
  }
}

async function handleRunSelected() {
  const itemsToScrape = trendsList.value.filter((i) => selectedKeywords.value.has(i.keyword));
  if (itemsToScrape.length === 0) return;

  isScraping.value = true;
  try {
    const res = await window.electronAPI.runExtensionSelected({
      items: toPlain(itemsToScrape),
      config: toPlain(config.value)
    });
    if (!res?.ok) {
      isScraping.value = false;
      appendLog({
        time: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
        level: 'error',
        text: res?.error || 'Không thể chạy Extension.'
      });
    }
  } catch (err) {
    isScraping.value = false;
    appendLog({
      time: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
      level: 'error',
      text: `Lỗi gọi runExtensionSelected: ${err?.message || err}`
    });
  }
}

async function handleStopScrape() {
  await window.electronAPI.stopExtension();
  isScraping.value = false;
}

function handleOpenDataFolder(folderPath) {
  const target = folderPath || `${config.value.baseDataDir}/data/${config.value.dateFolder}`;
  window.electronAPI.openFolder(target);
}

const renderingMap = ref({});

async function handleRenderVideo(item) {
  const info = completedMap.value[item.keyword];
  if (!info?.folder) return;
  renderingMap.value = { ...renderingMap.value, [item.keyword]: true };
  try {
    const res = await window.electronAPI.renderVideo({
      keywordDir: info.folder,
      config: toPlain(config.value)
    });
    if (res.ok && res.videoPath) {
      completedMap.value = {
        ...completedMap.value,
        [item.keyword]: { ...info, videoPath: res.videoPath }
      };
    }
  } finally {
    renderingMap.value = { ...renderingMap.value, [item.keyword]: false };
  }
}

function clearLogs() {
  logs.value = [];
}
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <img src="/icon.png" alt="VidNews" class="brand-logo" />
        <span class="dot" :class="{ active: extensionConnected }"></span>
        <div>
          <h1>VidNews Trends Scraper</h1>
          <p class="subtitle">
            <span v-if="extensionConnected" style="color: #4ade80">Extension đã kết nối (Chrome hiện tại)</span>
            <span v-else>Chưa kết nối Extension • Load thư mục /extension vào chrome://extensions</span>
          </p>
        </div>
      </div>

      <div class="topbar-actions">
        <div class="quick-pills" @click="showSettings = true" title="Bấm để mở Cài đặt">
          <span class="pill">{{ config.videoLanguage }}</span>
          <span class="pill">{{ config.videoWidth }}×{{ config.videoHeight }}</span>
          <span class="pill">Nghỉ {{ config.scenePauseSec }}s</span>
          <span class="pill">Delay {{ config.actionDelaySec }}s</span>
        </div>

        <button class="btn btn-secondary" @click="showApiDocs = true">
          API Docs
        </button>

        <button class="btn btn-secondary" @click="showSettings = true">
          ⚙ Cài đặt
        </button>

        <button
          v-if="!extensionConnected && extensionPath"
          class="btn btn-secondary"
          @click="handleOpenDataFolder(extensionPath)"
        >
          Mở /extension
        </button>

        <button
          v-if="!isScraping"
          class="btn btn-auto"
          :disabled="!extensionConnected"
          @click="handleRunAutoAll"
        >
          ▶ Chạy tự động (1 Click)
        </button>
        <button v-else class="btn btn-danger" @click="handleStopScrape">
          ■ Dừng cào
        </button>

        <button
          v-if="!isScraping && selectedCount > 0 && extensionConnected"
          class="btn btn-primary"
          @click="handleRunSelected"
        >
          Cào {{ selectedCount }} đã chọn
        </button>
      </div>
    </header>

    <!-- API Docs (cURL) Modal Popup -->
    <div v-if="showApiDocs" class="modal-backdrop" @click.self="showApiDocs = false">
      <div class="modal-card docs-modal">
        <div class="modal-header">
          <div>
            <h2>API Docs (WLAN / cURL)</h2>
            <p class="modal-sub">
              Base URL WLAN:
              <code>{{ apiBaseUrl }}</code>
              <span v-if="lanIps.length > 1"> • IP khác: {{ lanIps.slice(1).join(', ') }}</span>
              • Local: <code>http://127.0.0.1:{{ apiPort }}</code>
            </p>
          </div>
          <button class="btn-close" @click="showApiDocs = false">✕</button>
        </div>

        <div class="modal-body">
          <div class="settings-group">
            <div class="doc-head">
              <h3>1. Lấy danh sách video chưa up (có video.mp4 &amp; chưa có posted.json)</h3>
              <button
                class="btn-copy"
                @click="copyText('unposted', `curl -s &quot;${apiBaseUrl}/api/videos/unposted&quot;`)"
              >
                {{ copiedKey === 'unposted' ? 'Đã copy' : 'Copy cURL' }}
              </button>
            </div>
            <pre class="code-block">curl -s "{{ apiBaseUrl }}/api/videos/unposted"</pre>
            <p class="doc-note">Response JSON mẫu:</p>
            <pre class="code-block">{
  "ok": true,
  "total": 1,
  "videos": [
    {
      "id": "day_12_12_2026__spurs_vs_celtics_12_12_2026",
      "keyword": "spurs vs celtics",
      "language": "English (US)",
      "title": "Spurs And Celtics Clash In High Stakes 2026 NBA Cup Championship Final",
      "hook": "Spurs and Celtics collide in an explosive NBA Cup final showdown!",
      "musicId": "51",
      "musicQuery": "",
      "hasContent": true,
      "totalScenes": 13,
      "totalImages": 13,
      "downloadUrl": "{{ apiBaseUrl }}/api/videos/day_12_12_2026__spurs_vs_celtics_12_12_2026/download"
    }
  ]
}</pre>
          </div>

          <div class="settings-group">
            <div class="doc-head">
              <h3>2. Tải video theo ID (tự động tạo posted.json sau khi tải xong)</h3>
              <button
                class="btn-copy"
                @click="copyText('download', `curl -L -o video.mp4 &quot;${apiBaseUrl}/api/videos/day_12_12_2026__spurs_vs_celtics_12_12_2026/download&quot;`)"
              >
                {{ copiedKey === 'download' ? 'Đã copy' : 'Copy cURL' }}
              </button>
            </div>
            <pre class="code-block">curl -L -o video.mp4 "{{ apiBaseUrl }}/api/videos/&lt;ID&gt;/download"</pre>
            <p class="doc-note">
              Hoặc dùng query param: <code>curl -L -o video.mp4 "{{ apiBaseUrl }}/api/videos/download?id=&lt;ID&gt;"</code>
            </p>
          </div>

          <div class="settings-group">
            <div class="doc-head">
              <h3>3. Kiểm tra từ khóa đã làm video chưa</h3>
              <button
                class="btn-copy"
                @click="copyText('check', `curl -s -X POST &quot;${apiBaseUrl}/api/check-keyword-done&quot; -H &quot;Content-Type: application/json&quot; -d '{&quot;keyword&quot;:&quot;spurs vs celtics&quot;}'`)"
              >
                {{ copiedKey === 'check' ? 'Đã copy' : 'Copy cURL' }}
              </button>
            </div>
            <pre class="code-block">curl -s -X POST "{{ apiBaseUrl }}/api/check-keyword-done" \
  -H "Content-Type: application/json" \
  -d '{"keyword":"spurs vs celtics"}'</pre>
          </div>
        </div>
      </div>
    </div>

    <!-- Settings Modal Popup -->
    <div v-if="showSettings" class="modal-backdrop" @click.self="showSettings = false">
      <div class="modal-card">
        <div class="modal-header">
          <div>
            <h2>⚙ Cài đặt hệ thống</h2>
            <p class="modal-sub">Mọi thay đổi được tự động lưu ngay lập tức</p>
          </div>
          <button class="btn-close" @click="showSettings = false">✕</button>
        </div>

        <div class="modal-body">
          <div class="settings-group">
            <h3>Nguồn dữ liệu &amp; Giới hạn</h3>
            <div class="settings-grid">
              <div class="field span-2">
                <label>Google Trends URL</label>
                <input v-model="config.trendsUrl" type="text" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Thư mục ngày</label>
                <input v-model="config.dateFolder" type="text" placeholder="day_20_01_2027" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Số bài viết / từ khóa</label>
                <input v-model.number="config.maxArticles" type="number" min="1" max="10" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Tối đa ảnh (&gt;500px)</label>
                <input v-model.number="config.maxImages" type="number" min="1" max="100" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Giới hạn từ khóa (0 = tất cả)</label>
                <input v-model.number="config.maxKeywords" type="number" min="0" max="100" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Tối đa video trong kho (0 = không giới hạn)</label>
                <input v-model.number="config.maxStockVideos" type="number" min="0" max="500" />
              </div>
              <div class="field">
                <label>Chống trùng từ khóa (số ngày)</label>
                <input v-model.number="config.keywordDedupDays" type="number" min="1" max="30" :disabled="isScraping" />
              </div>
            </div>
          </div>

          <div class="settings-group">
            <h3>AI Gemini &amp; Ngôn ngữ</h3>
            <div class="settings-grid">
              <div class="field span-2">
                <label>Gemini API Key</label>
                <input v-model="config.geminiApiKey" type="password" placeholder="AIza..." :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Gemini Model</label>
                <input v-model="config.geminiModel" type="text" placeholder="gemini-3.5-flash-lite" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Ngôn ngữ video</label>
                <select v-model="config.videoLanguage" :disabled="isScraping">
                  <option value="Tiếng Việt">Tiếng Việt</option>
                  <option value="English (US)">English (US)</option>
                  <option value="日本語 (Japanese)">日本語 (Japanese)</option>
                  <option value="한국어 (Korean)">한국어 (Korean)</option>
                  <option value="中文 (Chinese)">中文 (Chinese)</option>
                  <option value="Español">Español</option>
                  <option value="Français">Français</option>
                </select>
              </div>
            </div>
          </div>

          <div class="settings-group">
            <h3>Giọng đọc (Voices / TTS)</h3>
            <div class="settings-grid">
              <div class="field">
                <label>Chế độ giọng đọc</label>
                <select v-model="config.voiceMode">
                  <option value="kokoro">1. Mặc định như cũ (KokoroWeb)</option>
                  <option value="gemini-tts">2. Gemini TTS (gemini-3.8-flash-tts)</option>
                </select>
              </div>
              <div class="field" v-if="config.voiceMode === 'gemini-tts'">
                <label>Gemini TTS Model</label>
                <input v-model="config.geminiTtsModel" type="text" placeholder="gemini-3.8-flash-tts" />
              </div>
              <div class="field" v-if="config.voiceMode === 'gemini-tts'">
                <label>Chọn nhanh kiểu đọc</label>
                <select @change="config.geminiTtsStyle = $event.target.value">
                  <option
                    v-for="p in GEMINI_TTS_STYLE_PRESETS"
                    :key="p.label"
                    :value="p.value"
                    :selected="config.geminiTtsStyle === p.value"
                  >
                    {{ p.label }}
                  </option>
                </select>
              </div>
              <div class="field" v-if="config.voiceMode === 'gemini-tts'">
                <label>Kiểu đọc tùy chỉnh (Style)</label>
                <input
                  v-model="config.geminiTtsStyle"
                  type="text"
                  placeholder="VD: Bản tin thời sự chuyên nghiệp, rõ ràng..."
                />
              </div>
              <div class="field span-2" v-if="config.voiceMode === 'gemini-tts'">
                <label>Câu nghe thử demo</label>
                <div class="preview-bar">
                  <input
                    v-model="previewText"
                    type="text"
                    placeholder="Nhập câu muốn nghe thử..."
                  />
                  <button
                    type="button"
                    class="btn-mini btn-preview-random"
                    :disabled="Boolean(previewLoadingId)"
                    @click="previewRandomGeminiVoice"
                  >
                    {{ previewLoadingId ? 'Đang tạo...' : '🎲 Nghe thử ngẫu nhiên' }}
                  </button>
                  <button
                    v-if="previewPlayingId"
                    type="button"
                    class="btn-mini btn-preview-stop"
                    @click="stopPreviewAudio"
                  >
                    ⏹ Dừng ({{ previewPlayingId }})
                  </button>
                </div>
                <div v-if="previewError" class="preview-error">{{ previewError }}</div>
              </div>
              <div class="field span-2" v-if="config.voiceMode === 'gemini-tts'">
                <div class="voice-header-row">
                  <label>
                    Chọn các giọng để random mỗi video ({{ (config.geminiTtsVoices || []).length }} đã chọn)
                  </label>
                  <div class="voice-actions">
                    <button type="button" class="btn-mini" @click="selectAllGeminiVoices">Chọn tất cả</button>
                    <button type="button" class="btn-mini" @click="resetDefaultGeminiVoices">Mặc định</button>
                    <button type="button" class="btn-mini" @click="clearGeminiVoices">Bỏ chọn</button>
                  </div>
                </div>
                <div class="voice-chip-grid">
                  <label
                    v-for="v in GEMINI_TTS_VOICES"
                    :key="v.id"
                    class="voice-chip"
                    :class="{
                      active: (config.geminiTtsVoices || []).includes(v.id),
                      playing: previewPlayingId === v.id
                    }"
                  >
                    <input
                      type="checkbox"
                      :checked="(config.geminiTtsVoices || []).includes(v.id)"
                      @change="toggleGeminiVoice(v.id)"
                    />
                    <span class="voice-name">{{ v.id }}</span>
                    <span class="voice-desc">{{ v.desc }}</span>
                    <button
                      type="button"
                      class="voice-play-btn"
                      :title="previewPlayingId === v.id ? 'Dừng nghe thử' : `Nghe thử ${v.id}`"
                      :disabled="Boolean(previewLoadingId && previewLoadingId !== v.id)"
                      @click.stop.prevent="previewGeminiVoice(v.id)"
                    >
                      {{ previewLoadingId === v.id ? '⏳' : previewPlayingId === v.id ? '⏹' : '▶' }}
                    </button>
                  </label>
                </div>
              </div>
            </div>
          </div>

          <div class="settings-group">
            <h3>Video FFmpeg &amp; Tốc độ thao tác</h3>
            <div class="settings-grid">
              <div class="field">
                <label>Tỷ lệ video (Rộng × Cao)</label>
                <div class="ratio-inputs">
                  <input v-model.number="config.videoWidth" type="number" min="360" max="2160" :disabled="isScraping" />
                  <span>×</span>
                  <input v-model.number="config.videoHeight" type="number" min="360" max="3840" :disabled="isScraping" />
                </div>
              </div>
              <div class="field">
                <label>Nghỉ mỗi cảnh (giây)</label>
                <input v-model.number="config.scenePauseSec" type="number" step="0.1" min="0" max="5" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Delay thao tác (giây)</label>
                <input v-model.number="config.actionDelaySec" type="number" step="0.5" min="0" max="15" :disabled="isScraping" />
              </div>
              <div class="field">
                <label>Âm lượng nhạc nền (%)</label>
                <input v-model.number="config.bgMusicVolumePercent" type="number" min="0" max="100" :disabled="isScraping" />
              </div>
              <div class="field span-2">
                <label>FFmpeg (binary / dll)</label>
                <input v-model="config.ffmpegPath" type="text" placeholder="/opt/homebrew/bin/ffmpeg" :disabled="isScraping" />
              </div>
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <span class="save-badge">✓ Tự động lưu cấu hình</span>
          <button class="btn btn-primary" @click="showSettings = false">Xong</button>
        </div>
      </div>
    </div>

    <div v-if="progress.total > 0" class="progress-bar-wrap">
      <div class="progress-meta">
        <span v-if="progress.status === 'running'">
          Đang xử lý ({{ progress.currentIndex + 1 }}/{{ progress.total }}):
          <strong>{{ progress.keyword }}</strong>
        </span>
        <span v-else-if="progress.status === 'waiting'">
          ⏳ {{ progress.waitLabel || progress.keyword }}
          <strong v-if="remainingCountdown"> ({{ remainingCountdown }})</strong>
        </span>
        <span v-else>Hoàn tất {{ progress.total }} từ khóa</span>
        <button class="btn-link" @click="handleOpenDataFolder('')">Mở thư mục data</button>
      </div>
      <div class="progress-track">
        <div
          class="progress-fill"
          :style="{
            width: `${Math.min(100, Math.round(((progress.status === 'done' ? progress.total : progress.currentIndex) / progress.total) * 100))}%`
          }"
        ></div>
      </div>
    </div>

    <div class="main-tabs">
      <div class="tabs-left">
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'scraper' }"
          @click="switchMainTab('scraper')"
        >
          Cào &amp; Tạo Video
        </button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'videos' }"
          @click="switchMainTab('videos')"
        >
          Danh sách Video ({{ videoCounts.all }})
        </button>
      </div>

      <div class="active-status-bar" :class="`status-${progress.status || 'idle'}`">
        <span class="status-dot"></span>
        <template v-if="progress.status === 'waiting'">
          <span class="status-text">{{ progress.waitLabel || 'Đang chờ...' }}</span>
          <span v-if="remainingCountdown" class="countdown-pill">{{ remainingCountdown }}</span>
        </template>
        <template v-else-if="progress.status === 'running'">
          <span class="status-text">
            Đang chạy ({{ progress.currentIndex + 1 }}/{{ progress.total }}):
            <strong>{{ progress.keyword }}</strong>
          </span>
        </template>
        <template v-else-if="progress.status === 'done'">
          <span class="status-text">Đã hoàn tất</span>
        </template>
        <template v-else>
          <span class="status-text">{{ extensionConnected ? 'Sẵn sàng' : 'Chờ kết nối Extension' }}</span>
        </template>
      </div>
    </div>

    <main v-if="activeTab === 'scraper'" class="main-grid">
      <section class="card">
        <div class="card-header">
          <h2>Danh sách từ khóa ({{ trendsList.length }})</h2>
          <button
            v-if="trendsList.length > 0"
            class="btn-link"
            :disabled="isScraping"
            @click="toggleSelectAll"
          >
            {{ allSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả' }}
          </button>
        </div>

        <div class="card-body list-body">
          <div v-if="trendsList.length === 0" class="empty-state">
            Cài thư mục <strong>/extension</strong> vào Chrome, sau đó bấm <strong>"▶ Chạy tự động (1 Click)"</strong>.
          </div>

          <div
            v-for="item in trendsList"
            :key="item.index"
            class="trend-row"
            :class="{
              selected: selectedKeywords.has(item.keyword),
              'is-running': isRunningKeyword(item.keyword),
              'is-duplicate': !isRunningKeyword(item.keyword) && isDuplicateKeyword(item.keyword)
            }"
            @click="toggleSelect(item.keyword)"
          >
            <input
              type="checkbox"
              :checked="selectedKeywords.has(item.keyword)"
              :disabled="isScraping"
              @click.stop="toggleSelect(item.keyword)"
            />
            <div class="trend-info">
              <div class="trend-keyword">{{ item.keyword }}</div>
              <div class="trend-meta">
                <span v-if="item.volume">{{ item.volume }}</span>
                <span v-if="isRunningKeyword(item.keyword)" class="badge badge-running">
                  Đang chạy
                </span>
                <span
                  v-else-if="isDuplicateKeyword(item.keyword) && !completedMap[item.keyword]"
                  class="badge badge-dup"
                >
                  Đã làm / Trùng
                </span>
                <span
                  v-if="completedMap[item.keyword]"
                  class="badge"
                  :class="completedMap[item.keyword].ok ? 'badge-ok' : 'badge-err'"
                >
                  <template v-if="completedMap[item.keyword].ok">
                    {{ completedMap[item.keyword].articlesSaved }} tin • {{ completedMap[item.keyword].imagesSaved }} ảnh
                  </template>
                  <template v-else>Lỗi</template>
                </span>
              </div>
            </div>
            <button
              v-if="completedMap[item.keyword]?.folder"
              class="btn-mini"
              :disabled="renderingMap[item.keyword]"
              @click.stop="handleRenderVideo(item)"
            >
              {{ renderingMap[item.keyword] ? 'Đang ghép...' : (completedMap[item.keyword].videoPath ? 'Ghép lại' : 'Tạo Video') }}
            </button>
            <button
              v-if="completedMap[item.keyword]?.folder"
              class="btn-mini"
              @click.stop="handleOpenDataFolder(completedMap[item.keyword].folder)"
            >
              Mở
            </button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2>Nhật ký hoạt động</h2>
          <button class="btn-link" @click="clearLogs">Xóa log</button>
        </div>
        <div ref="logBodyRef" class="card-body log-body">
          <div v-if="logs.length === 0" class="empty-state">Chưa có log hoạt động.</div>
          <div v-for="(log, idx) in logs" :key="idx" class="log-line" :class="log.level">
            <span class="log-time">[{{ log.time }}]</span>
            <span class="log-text">{{ log.text }}</span>
          </div>
        </div>
      </section>
    </main>

    <section v-else class="card videos-panel">
      <div class="card-header videos-header">
        <div class="sub-tabs">
          <button
            class="sub-tab-btn"
            :class="{ active: videoFilter === 'all' }"
            @click="videoFilter = 'all'"
          >
            Tất cả ({{ videoCounts.all }})
          </button>
          <button
            class="sub-tab-btn"
            :class="{ active: videoFilter === 'unposted' }"
            @click="videoFilter = 'unposted'"
          >
            Chưa post ({{ videoCounts.unposted }})
          </button>
          <button
            class="sub-tab-btn"
            :class="{ active: videoFilter === 'posted' }"
            @click="videoFilter = 'posted'"
          >
            Đã posted ({{ videoCounts.posted }})
          </button>
        </div>

        <button class="btn-link" :disabled="isLoadingVideos" @click="loadVideos">
          {{ isLoadingVideos ? 'Đang tải...' : '↻ Làm mới' }}
        </button>
      </div>

      <div class="card-body videos-body">
        <div v-if="filteredVideos.length === 0" class="empty">
          Không có video nào trong mục này.
        </div>

        <div v-else class="video-list">
          <div v-for="v in filteredVideos" :key="v.id" class="video-item">
            <div class="video-main">
              <div class="video-title-row">
                <span class="badge" :class="v.posted ? 'badge-ok' : 'badge-pending'">
                  {{ v.posted ? 'Đã posted' : 'Chưa post' }}
                </span>
                <strong class="video-title">{{ v.title || v.keyword }}</strong>
              </div>
              <p v-if="v.hook" class="video-hook">{{ v.hook }}</p>
              <div class="video-meta">
                <span>Từ khóa: <strong>{{ v.keyword }}</strong></span>
                <span>• {{ v.language || 'N/A' }}</span>
                <span>• {{ v.totalScenes }} cảnh / {{ v.totalImages }} ảnh</span>
                <span>• {{ v.dayFolder }}</span>
                <span v-if="v.posted && v.downloadedAt">
                  • Lấy lúc: {{ new Date(v.downloadedAt).toLocaleString('vi-VN') }}
                </span>
              </div>
            </div>

            <div class="video-actions">
              <button class="btn btn-secondary btn-sm" @click="handleOpenDataFolder(v.folderPath)">
                Mở thư mục
              </button>
              <button class="btn btn-secondary btn-sm" @click="copyText(`url_${v.id}`, v.downloadUrl)">
                {{ copiedKey === `url_${v.id}` ? 'Đã copy Link' : 'Copy Link tải' }}
              </button>
              <button class="btn btn-secondary btn-sm" @click="copyText(`id_${v.id}`, v.id)">
                {{ copiedKey === `id_${v.id}` ? 'Đã copy ID' : 'Copy ID' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 16px 20px;
  gap: 14px;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.brand-logo {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  object-fit: cover;
  border: 1px solid #334155;
}

.dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #ef4444;
  box-shadow: 0 0 8px rgba(239, 68, 68, 0.5);
}

.dot.active {
  background: #22c55e;
  box-shadow: 0 0 10px rgba(34, 197, 94, 0.6);
}

h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
}

.subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: #94a3b8;
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.quick-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.pill {
  background: #0f172a;
  border: 1px solid #1e293b;
  color: #94a3b8;
  font-size: 11px;
  font-weight: 500;
  padding: 5px 9px;
  border-radius: 999px;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.quick-pills:hover .pill {
  border-color: #334155;
  color: #e2e8f0;
}

.btn {
  border: none;
  border-radius: 8px;
  padding: 9px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease, transform 0.1s ease;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-auto {
  background: linear-gradient(135deg, #22c55e, #16a34a);
  color: #fff;
  box-shadow: 0 0 14px rgba(34, 197, 94, 0.35);
}

.btn-primary {
  background: #2563eb;
  color: #fff;
}

.btn-secondary {
  background: #1e293b;
  color: #e2e8f0;
  border: 1px solid #334155;
}

.btn-danger {
  background: #dc2626;
  color: #fff;
}

.btn-link {
  background: none;
  border: none;
  color: #60a5fa;
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}

.btn-mini {
  background: #1e293b;
  border: 1px solid #334155;
  color: #cbd5e1;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11px;
  cursor: pointer;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(2, 6, 23, 0.72);
  backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.modal-card {
  width: 100%;
  max-width: 740px;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 14px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid #1e293b;
}

.modal-header h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.modal-sub {
  margin: 3px 0 0;
  font-size: 12px;
  color: #64748b;
}

.btn-close {
  background: #1e293b;
  border: 1px solid #334155;
  color: #cbd5e1;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
}

.btn-close:hover {
  background: #334155;
}

.modal-body {
  padding: 18px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.settings-group {
  background: rgba(2, 6, 23, 0.45);
  border: 1px solid #1e293b;
  border-radius: 10px;
  padding: 14px;
}

.settings-group h3 {
  margin: 0 0 12px;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #60a5fa;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.span-2 {
  grid-column: span 2;
}

.field label {
  font-size: 11.5px;
  color: #94a3b8;
  font-weight: 600;
}

.field input,
.field select {
  background: #020617;
  border: 1px solid #334155;
  border-radius: 7px;
  padding: 8px 11px;
  color: #f1f5f9;
  font-size: 12.5px;
  width: 100%;
  outline: none;
  transition: border-color 0.15s ease;
}

.field input:focus,
.field select:focus {
  border-color: #3b82f6;
}

.ratio-inputs {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ratio-inputs span {
  color: #64748b;
  font-size: 13px;
}

.modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  border-top: 1px solid #1e293b;
  background: #0b1222;
}

.save-badge {
  font-size: 12px;
  color: #4ade80;
  font-weight: 500;
}

.progress-bar-wrap {
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 10px;
  padding: 10px 14px;
}

.progress-meta {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  margin-bottom: 6px;
}

.progress-track {
  height: 6px;
  background: #1e293b;
  border-radius: 999px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #3b82f6, #22c55e);
  transition: width 0.25s ease;
}

.main-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1.1fr;
  gap: 14px;
}

.card {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 10px;
  overflow: hidden;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid #1e293b;
}

.card-header h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.card-body {
  flex: 1;
  overflow-y: auto;
  padding: 10px;
}

.empty-state {
  color: #64748b;
  font-size: 13px;
  text-align: center;
  padding: 36px 16px;
}

.trend-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: 8px;
  cursor: pointer;
  border: 1px solid transparent;
}

.trend-row:hover {
  background: #1e293b;
}

.trend-row.selected {
  border-color: #1d4ed8;
  background: rgba(37, 99, 235, 0.08);
}

.trend-row.is-running {
  border-color: #22c55e;
  background: rgba(34, 197, 94, 0.14);
}

.trend-row.is-running .trend-keyword {
  color: #4ade80;
}

.trend-row.is-duplicate {
  border-color: rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.08);
}

.trend-row.is-duplicate .trend-keyword {
  color: #fbbf24;
}

.badge-running {
  background: rgba(34, 197, 94, 0.2);
  color: #4ade80;
}

.badge-dup {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}

.trend-info {
  flex: 1;
  min-width: 0;
}

.trend-keyword {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.trend-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  font-size: 11px;
  color: #94a3b8;
}

.badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
}

.badge-ok {
  background: rgba(34, 197, 94, 0.15);
  color: #4ade80;
}

.badge-err {
  background: rgba(239, 68, 68, 0.15);
  color: #f87171;
}

.log-body {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
}

.log-line {
  padding: 2px 4px;
  word-break: break-word;
}

.log-line.error {
  color: #f87171;
}

.log-line.warn {
  color: #fbbf24;
}

.log-time {
  color: #64748b;
  margin-right: 6px;
}

.docs-modal {
  max-width: 780px;
}

.doc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}

.doc-head h3 {
  margin: 0;
}

.btn-copy {
  background: #1e293b;
  color: #e2e8f0;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.btn-copy:hover {
  background: #334155;
}

.code-block {
  margin: 0 0 8px;
  padding: 10px 12px;
  background: #020617;
  border: 1px solid #1e293b;
  border-radius: 8px;
  color: #38bdf8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
}

.doc-note {
  margin: 4px 0 6px;
  font-size: 12px;
  color: #94a3b8;
}

.main-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid #1e293b;
  padding-bottom: 8px;
}

.tabs-left {
  display: flex;
  gap: 8px;
}

.active-status-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  background: #0f172a;
  border: 1px solid #1e293b;
  font-size: 12px;
  color: #94a3b8;
  max-width: 560px;
}

.active-status-bar.status-running {
  border-color: rgba(34, 197, 94, 0.4);
  color: #e2e8f0;
}

.active-status-bar.status-waiting {
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #64748b;
  flex-shrink: 0;
}

.status-running .status-dot {
  background: #22c55e;
  box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
}

.status-waiting .status-dot {
  background: #f59e0b;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.7);
}

.status-done .status-dot {
  background: #38bdf8;
}

.status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.countdown-pill {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-weight: 700;
  font-size: 12px;
  color: #fbbf24;
  background: rgba(245, 158, 11, 0.15);
  padding: 2px 8px;
  border-radius: 999px;
  flex-shrink: 0;
}

.tab-btn {
  background: #0f172a;
  color: #94a3b8;
  border: 1px solid #1e293b;
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.tab-btn.active {
  background: #1e293b;
  color: #f8fafc;
  border-color: #38bdf8;
}

.videos-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.videos-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.sub-tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.sub-tab-btn {
  background: transparent;
  color: #94a3b8;
  border: 1px solid #334155;
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.sub-tab-btn.active {
  background: rgba(56, 189, 248, 0.15);
  color: #38bdf8;
  border-color: #38bdf8;
}

.videos-body {
  flex: 1;
  overflow-y: auto;
}

.video-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.video-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 14px;
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 10px;
}

.video-main {
  flex: 1;
  min-width: 0;
}

.video-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.video-title {
  font-size: 14px;
  color: #f1f5f9;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.video-hook {
  margin: 0 0 6px;
  font-size: 12.5px;
  color: #cbd5e1;
}

.video-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11.5px;
  color: #94a3b8;
}

.video-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.btn-sm {
  padding: 6px 10px;
  font-size: 12px;
}

.badge-pending {
  background: rgba(251, 191, 36, 0.15);
  color: #fbbf24;
}

.voice-header-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.voice-actions {
  display: flex;
  gap: 6px;
}

.btn-mini {
  padding: 3px 8px;
  font-size: 11px;
  border-radius: 6px;
  border: 1px solid #334155;
  background: #1e293b;
  color: #cbd5e1;
  cursor: pointer;
}

.btn-mini:hover {
  background: #334155;
  color: #f8fafc;
}

.voice-chip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
  max-height: 200px;
  overflow-y: auto;
  padding: 8px;
  border-radius: 8px;
  background: #0f172a;
  border: 1px solid #334155;
}

.voice-chip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid #1e293b;
  background: #1e293b;
  cursor: pointer;
  font-size: 12px;
  color: #cbd5e1;
  user-select: none;
}

.voice-chip.active {
  border-color: #38bdf8;
  background: rgba(56, 189, 248, 0.12);
  color: #f8fafc;
}

.voice-chip input[type='checkbox'] {
  width: auto;
  margin: 0;
  accent-color: #38bdf8;
}

.voice-name {
  font-weight: 600;
}

.voice-desc {
  font-size: 10.5px;
  color: #94a3b8;
  margin-left: auto;
}

.voice-chip.playing {
  border-color: #22c55e;
  box-shadow: 0 0 0 1px rgba(34, 197, 94, 0.35);
}

.voice-play-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  border-radius: 5px;
  border: 1px solid #334155;
  background: #0f172a;
  color: #e2e8f0;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
  margin-left: 4px;
}

.voice-play-btn:hover:not(:disabled) {
  background: #38bdf8;
  border-color: #38bdf8;
  color: #0f172a;
}

.voice-play-btn:disabled {
  opacity: 0.5;
  cursor: wait;
}

.preview-bar {
  display: flex;
  gap: 8px;
  align-items: center;
}

.preview-bar input {
  flex: 1;
}

.btn-preview-random {
  padding: 7px 10px;
  font-size: 12px;
  white-space: nowrap;
  background: rgba(56, 189, 248, 0.14);
  border-color: #38bdf8;
  color: #e0f2fe;
}

.btn-preview-stop {
  padding: 7px 10px;
  font-size: 12px;
  white-space: nowrap;
  background: rgba(239, 68, 68, 0.15);
  border-color: #ef4444;
  color: #fecaca;
}

.preview-error {
  margin-top: 4px;
  font-size: 12px;
  color: #f87171;
}
</style>
