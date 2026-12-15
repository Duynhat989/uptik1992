const serverBadge = document.getElementById('serverBadge');
const pingInfo = document.getElementById('pingInfo');
const autoUploadToggle = document.getElementById('autoUploadToggle');
const dailyCountInfo = document.getElementById('dailyCountInfo');
const maxPerDayInput = document.getElementById('maxPerDayInput');
const btnSaveLimit = document.getElementById('btnSaveLimit');
const statusMsg = document.getElementById('statusMsg');
const btnUploadNow = document.getElementById('btnUploadNow');
const btnRefresh = document.getElementById('btnRefresh');
const btnOpenStudio = document.getElementById('btnOpenStudio');
const videoCount = document.getElementById('videoCount');
const videoList = document.getElementById('videoList');
const logList = document.getElementById('logList');
const reportEnabledToggle = document.getElementById('reportEnabledToggle');
const telegramTokenInput = document.getElementById('telegramTokenInput');
const telegramRoomInput = document.getElementById('telegramRoomInput');
const btnSaveReport = document.getElementById('btnSaveReport');
const btnTestReport = document.getElementById('btnTestReport');
const reportFeedback = document.getElementById('reportFeedback');

let reportFieldsInitialized = false;
let limitFieldInitialized = false;

function renderState(s) {
  if (!s) return;

  if (s.serverConnected) {
    serverBadge.textContent = 'Đã kết nối';
    serverBadge.className = 'badge online';
  } else {
    serverBadge.textContent = 'Mất kết nối';
    serverBadge.className = 'badge offline';
  }

  const timeStr = s.lastPingAt
    ? new Date(s.lastPingAt).toLocaleTimeString('vi-VN', { hour12: false })
    : '--:--:--';
  pingInfo.textContent = `#${s.pingCount || 0} (${timeStr})`;

  autoUploadToggle.checked = Boolean(s.autoUpload);
  statusMsg.textContent = s.statusMessage || '';

  const maxPerDay = Number(s.maxUploadsPerDay) || 0;
  const todayCount = Number(s.todayUploadCount) || 0;
  dailyCountInfo.textContent = maxPerDay > 0 ? `${todayCount} / ${maxPerDay}` : `${todayCount} (Không giới hạn)`;

  if (!limitFieldInitialized) {
    maxPerDayInput.value = String(maxPerDay);
    limitFieldInitialized = true;
  }

  if (!reportFieldsInitialized) {
    reportEnabledToggle.checked = s.reportEnabled !== false;
    telegramTokenInput.value = s.telegramToken || '';
    telegramRoomInput.value = s.telegramRoomId || '';
    reportFieldsInitialized = true;
  }

  const videos = Array.isArray(s.videos) ? s.videos : [];
  videoCount.textContent = String(videos.length);
  btnUploadNow.disabled = Boolean(s.isUploading) || videos.length === 0;

  if (videos.length === 0) {
    videoList.innerHTML = '<div class="empty">Chưa có video chưa đăng trong /data</div>';
  } else {
    videoList.innerHTML = '';
    for (const v of videos) {
      const item = document.createElement('div');
      item.className = 'video-item';

      const meta = document.createElement('div');
      meta.className = 'video-meta';

      const kw = document.createElement('div');
      kw.className = 'video-kw';
      kw.textContent = `${v.keyword || v.kwFolder} (${v.dayFolder})`;

      const ttl = document.createElement('div');
      ttl.className = 'video-title';
      ttl.textContent = v.title || v.hook || v.id;

      meta.appendChild(kw);
      meta.appendChild(ttl);

      const btn = document.createElement('button');
      btn.className = 'btn-mini';
      btn.textContent = s.currentVideoId === v.id ? 'Đang up...' : 'Up ngay';
      btn.disabled = Boolean(s.isUploading);
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'UPLOAD_NEXT_NOW', videoId: v.id }, () => refreshState());
      });

      item.appendChild(meta);
      item.appendChild(btn);
      videoList.appendChild(item);
    }
  }

  const logs = Array.isArray(s.logs) ? s.logs : [];
  logList.innerHTML = '';
  for (const entry of logs.slice(-25).reverse()) {
    const row = document.createElement('div');
    row.className = `log-row ${entry.level || 'info'}`;
    row.textContent = `[${entry.time}] ${entry.text}`;
    logList.appendChild(row);
  }
}

function refreshState() {
  chrome.runtime.sendMessage({ type: 'GET_STATE' }, (res) => {
    if (chrome.runtime.lastError) return;
    renderState(res);
  });
}

autoUploadToggle.addEventListener('change', () => {
  chrome.runtime.sendMessage({
    type: 'SET_AUTO_UPLOAD',
    enabled: autoUploadToggle.checked
  });
});

function saveDailyLimit() {
  const val = Math.max(0, Math.floor(Number(maxPerDayInput.value) || 0));
  maxPerDayInput.value = String(val);
  chrome.runtime.sendMessage(
    { type: 'SET_MAX_UPLOADS_PER_DAY', maxUploadsPerDay: val },
    () => refreshState()
  );
}

btnSaveLimit.addEventListener('click', saveDailyLimit);
maxPerDayInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveDailyLimit();
});

btnUploadNow.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'UPLOAD_NEXT_NOW' }, () => refreshState());
});

btnRefresh.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'REFRESH_VIDEOS' }, (res) => {
    if (res?.state) renderState(res.state);
  });
});

btnOpenStudio.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_TIKTOK_STUDIO' });
});

function showReportFeedback(msg, isError = false) {
  reportFeedback.textContent = msg;
  reportFeedback.className = `report-feedback ${isError ? 'err' : 'ok'}`;
}

function saveReportConfig(callback) {
  chrome.runtime.sendMessage(
    {
      type: 'SAVE_REPORT_CONFIG',
      reportEnabled: reportEnabledToggle.checked,
      telegramToken: telegramTokenInput.value.trim(),
      telegramRoomId: telegramRoomInput.value.trim()
    },
    (res) => {
      if (callback) callback(res);
    }
  );
}

reportEnabledToggle.addEventListener('change', () => {
  saveReportConfig(() => {
    showReportFeedback(reportEnabledToggle.checked ? 'Đã bật báo cáo.' : 'Đã tắt báo cáo.');
  });
});

btnSaveReport.addEventListener('click', () => {
  saveReportConfig(() => {
    showReportFeedback('Đã lưu Token & Room ID.');
  });
});

btnTestReport.addEventListener('click', () => {
  const token = telegramTokenInput.value.trim();
  const roomId = telegramRoomInput.value.trim();
  if (!token || !roomId) {
    showReportFeedback('Vui lòng nhập đủ Bot Token và Room ID.', true);
    return;
  }
  showReportFeedback('Đang gửi thử...');
  saveReportConfig(() => {
    chrome.runtime.sendMessage(
      {
        type: 'TEST_TELEGRAM_REPORT',
        telegramToken: token,
        telegramRoomId: roomId
      },
      (res) => {
        if (chrome.runtime.lastError) {
          showReportFeedback(chrome.runtime.lastError.message, true);
          return;
        }
        if (res?.ok) {
          showReportFeedback('Gửi thử thành công!');
        } else {
          showReportFeedback(`Lỗi: ${res?.error || 'Không gửi được'}`, true);
        }
      }
    );
  });
});

refreshState();
setInterval(refreshState, 1500);
