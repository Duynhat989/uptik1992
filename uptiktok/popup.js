const serverBadge = document.getElementById('serverBadge');
const pingInfo = document.getElementById('pingInfo');
const autoUploadToggle = document.getElementById('autoUploadToggle');
const statusMsg = document.getElementById('statusMsg');
const btnUploadNow = document.getElementById('btnUploadNow');
const btnRefresh = document.getElementById('btnRefresh');
const btnOpenStudio = document.getElementById('btnOpenStudio');
const videoCount = document.getElementById('videoCount');
const videoList = document.getElementById('videoList');
const logList = document.getElementById('logList');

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

refreshState();
setInterval(refreshState, 1500);
