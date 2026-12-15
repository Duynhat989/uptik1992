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
const realtimeClock = document.getElementById('realtimeClock');
const windowStatusBadge = document.getElementById('windowStatusBadge');
const timezoneSelect = document.getElementById('timezoneSelect');
const windowEnabledToggle = document.getElementById('windowEnabledToggle');
const windowStartInput = document.getElementById('windowStartInput');
const windowEndInput = document.getElementById('windowEndInput');
const minIntervalInput = document.getElementById('minIntervalInput');
const cooldownInfo = document.getElementById('cooldownInfo');
const btnSaveSchedule = document.getElementById('btnSaveSchedule');
const scheduleFeedback = document.getElementById('scheduleFeedback');

let reportFieldsInitialized = false;
let limitFieldInitialized = false;
let scheduleFieldsInitialized = false;
let latestState = null;

function formatTimeInTz(tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    const hh = map.hour === '24' ? '00' : map.hour;
    return {
      text: `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`,
      minutesOfDay: Number(hh) * 60 + Number(map.minute)
    };
  } catch {
    return { text: new Date().toLocaleTimeString('vi-VN', { hour12: false }), minutesOfDay: 0 };
  }
}

function parseHHMM(val, fallback) {
  const m = String(val || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

function updateRealtimeClockAndCooldown() {
  const tz = timezoneSelect.value || latestState?.timezone || 'Asia/Ho_Chi_Minh';
  const info = formatTimeInTz(tz);
  realtimeClock.textContent = info.text;

  const winEnabled = windowEnabledToggle.checked;
  if (!winEnabled) {
    windowStatusBadge.textContent = 'Mọi giờ';
    windowStatusBadge.className = 'badge online';
  } else {
    const startMin = parseHHMM(windowStartInput.value, 0);
    const endMin = parseHHMM(windowEndInput.value, 1439);
    const cur = info.minutesOfDay;
    const allowed = startMin <= endMin ? cur >= startMin && cur <= endMin : cur >= startMin || cur <= endMin;
    if (allowed) {
      windowStatusBadge.textContent = 'Trong giờ';
      windowStatusBadge.className = 'badge online';
    } else {
      windowStatusBadge.textContent = 'Ngoài giờ';
      windowStatusBadge.className = 'badge offline';
    }
  }

  const minMins = Math.max(0, Number(latestState?.minIntervalMinutes ?? minIntervalInput.value) || 0);
  const lastAt = Number(latestState?.lastUploadAt) || 0;
  if (minMins > 0 && lastAt > 0) {
    const remMs = Math.max(0, minMins * 60 * 1000 - (Date.now() - lastAt));
    if (remMs > 0) {
      const totalSec = Math.ceil(remMs / 1000);
      const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
      const ss = String(totalSec % 60).padStart(2, '0');
      cooldownInfo.textContent = `Chờ giãn cách: còn ${mm}:${ss}`;
    } else {
      cooldownInfo.textContent = `Giãn cách ${minMins} phút: Đã sẵn sàng`;
    }
  } else {
    cooldownInfo.textContent = minMins > 0 ? `Giãn cách tối thiểu: ${minMins} phút` : 'Không giới hạn giãn cách';
  }
}

function renderState(s) {
  if (!s) return;
  latestState = s;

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

  if (!scheduleFieldsInitialized) {
    if (s.timezone) {
      const exists = Array.from(timezoneSelect.options).some((o) => o.value === s.timezone);
      if (!exists) {
        const opt = document.createElement('option');
        opt.value = s.timezone;
        opt.textContent = s.timezone;
        timezoneSelect.appendChild(opt);
      }
      timezoneSelect.value = s.timezone;
    }
    windowEnabledToggle.checked = s.uploadWindowEnabled !== false;
    windowStartInput.value = s.uploadWindowStart || '00:00';
    windowEndInput.value = s.uploadWindowEnd || '23:59';
    minIntervalInput.value = String(Number(s.minIntervalMinutes) || 0);
    scheduleFieldsInitialized = true;
  }

  updateRealtimeClockAndCooldown();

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

btnSaveSchedule.addEventListener('click', () => {
  const minInterval = Math.max(0, Math.floor(Number(minIntervalInput.value) || 0));
  minIntervalInput.value = String(minInterval);
  chrome.runtime.sendMessage(
    {
      type: 'SAVE_SCHEDULE_CONFIG',
      timezone: timezoneSelect.value,
      uploadWindowEnabled: windowEnabledToggle.checked,
      uploadWindowStart: windowStartInput.value || '00:00',
      uploadWindowEnd: windowEndInput.value || '23:59',
      minIntervalMinutes: minInterval
    },
    () => {
      scheduleFeedback.textContent = 'Đã lưu múi giờ & lịch upload.';
      scheduleFeedback.className = 'report-feedback ok';
      refreshState();
    }
  );
});

timezoneSelect.addEventListener('change', updateRealtimeClockAndCooldown);
windowEnabledToggle.addEventListener('change', updateRealtimeClockAndCooldown);
windowStartInput.addEventListener('change', updateRealtimeClockAndCooldown);
windowEndInput.addEventListener('change', updateRealtimeClockAndCooldown);

refreshState();
updateRealtimeClockAndCooldown();
setInterval(refreshState, 1500);
setInterval(updateRealtimeClockAndCooldown, 1000);
