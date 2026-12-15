const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const progressBox = document.getElementById('progressBox');
const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');

function refreshStatus() {
  chrome.runtime.sendMessage({ type: 'GET_STATE' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      statusDot.classList.remove('ok');
      statusText.textContent = 'Extension chưa sẵn sàng';
      return;
    }

    if (res.electronConnected) {
      statusDot.classList.add('ok');
      statusText.textContent = 'Đã kết nối ứng dụng VidNews';
    } else {
      statusDot.classList.remove('ok');
      statusText.textContent = 'Chưa thấy ứng dụng VidNews (mở app Electron trước)';
    }

    btnStart.disabled = !res.electronConnected || res.isRunning;
    btnStop.disabled = !res.isRunning;
    progressBox.textContent = res.statusMessage || 'Sẵn sàng.';
  });
}

btnStart.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'START_AUTO' }, () => refreshStatus());
});

btnStop.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'STOP_AUTO' }, () => refreshStatus());
});

refreshStatus();
const timer = setInterval(refreshStatus, 1000);
window.addEventListener('unload', () => clearInterval(timer));
