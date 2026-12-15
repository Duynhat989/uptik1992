(() => {
  if (window.__uptiktokUploaderLoaded) return;
  window.__uptiktokUploaderLoaded = true;

  let uploadBuffer = {
    filename: 'video.mp4',
    mimeType: 'video/mp4',
    totalChunks: 0,
    totalBytes: 0,
    chunks: [],
    metadata: null
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clickedPopupButtons = new WeakSet();

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function autoConfirmUploadPopups() {
    const modalSelectors = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '.TUXModal',
      '[data-e2e*="modal"]',
      '[class*="Modal"]',
      '[class*="Dialog"]'
    ];

    const modals = [];
    for (const sel of modalSelectors) {
      document.querySelectorAll(sel).forEach((m) => {
        if (isElementVisible(m) && !modals.includes(m)) {
          modals.push(m);
        }
      });
    }

    const rejectRe = /^(cancel|hủy|huỷ|close|đóng|back|quay lại|delete|xóa|xoá|remove|edit|chỉnh sửa|schedule|lên lịch|save draft|lưu bản nháp|manage your posts|quản lý bài đăng|view profile|xem hồ sơ|upload another|tải video khác|continue editing|tiếp tục chỉnh sửa)$/i;
    const confirmRe = /^(post now|post anyway|post|continue to post|continue|confirm|ok|got it|agree|accept|allow|turn on|replace|yes|đăng ngay|tiếp tục đăng|đăng|tiếp tục|xác nhận|đồng ý|chấp nhận|cho phép|tôi đã hiểu|đã hiểu|thay thế|có)$/i;
    const draftDiscardRe = /^(discard|bỏ bản nháp|hủy bản nháp)$/i;

    for (const modal of modals) {
      const modalText = (modal.innerText || '').toLowerCase();
      // Do not dismiss final upload-success dialog before success check reads it
      if (
        modalText.includes('your video is being uploaded') ||
        modalText.includes('video has been uploaded') ||
        modalText.includes('manage your posts') ||
        modalText.includes('video của bạn đang được tải lên') ||
        modalText.includes('đã tải video lên')
      ) {
        continue;
      }

      const buttons = Array.from(modal.querySelectorAll('button, [role="button"]'));
      for (const btn of buttons) {
        if (clickedPopupButtons.has(btn)) continue;
        if (!isElementVisible(btn) || !isButtonEnabled(btn)) continue;

        const txt = (btn.innerText || btn.textContent || '').trim().replace(/\s+/g, ' ');
        if (!txt || rejectRe.test(txt)) continue;

        const isDraftModal =
          modalText.includes('draft') ||
          modalText.includes('bản nháp') ||
          modalText.includes('unfinished') ||
          modalText.includes('chưa hoàn thành');

        const isConfirmAttr =
          btn.matches('button[data-e2e="confirm_button"], button[data-e2e*="confirm"], button[data-e2e*="accept"]');

        if (isConfirmAttr || confirmRe.test(txt) || (isDraftModal && draftDiscardRe.test(txt))) {
          clickedPopupButtons.add(btn);
          btn.click();
          return true;
        }
      }
    }
    return false;
  }

  function base64ToUint8Array(base64) {
    const bin = atob(base64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function assembleFile() {
    const partArrays = uploadBuffer.chunks.map((b64) => base64ToUint8Array(b64));
    const totalLen = partArrays.reduce((acc, arr) => acc + arr.length, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const arr of partArrays) {
      merged.set(arr, offset);
      offset += arr.length;
    }
    return new File([merged], uploadBuffer.filename || 'video.mp4', {
      type: uploadBuffer.mimeType || 'video/mp4',
      lastModified: Date.now()
    });
  }

  async function waitForSelector(selectors, timeoutMs = 30000) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const sel of list) {
        const el = document.querySelector(sel);
        if (el) return el;
      }
      await sleep(400);
    }
    return null;
  }

  function findPostButton() {
    const byAttr = document.querySelector('button[data-e2e="post_video_button"]');
    if (byAttr) return byAttr;

    const buttons = Array.from(document.querySelectorAll('button'));
    for (const btn of buttons) {
      const txt = (btn.innerText || btn.textContent || '').trim();
      if (/^(Post|Đăng|Đăng bài)$/i.test(txt)) {
        return btn;
      }
    }
    return null;
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    const style = window.getComputedStyle(btn);
    if (style.pointerEvents === 'none' || style.opacity === '0') return false;
    return true;
  }

  function randomDelay(minMs, maxMs) {
    return Math.floor(minMs + Math.random() * (maxMs - minMs + 1));
  }

  async function typeCharNaturally(editor, ch) {
    if (ch === '\n') {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      const ok = document.execCommand('insertLineBreak', false, null) || document.execCommand('insertText', false, '\n');
      if (!ok) {
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }));
      }
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await sleep(randomDelay(110, 210));
      return;
    }

    const codePoint = ch.codePointAt(0) || 0;
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: ch, keyCode: codePoint, which: codePoint, bubbles: true, cancelable: true }));
    const inserted = document.execCommand('insertText', false, ch);
    if (!inserted) {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }));
    }
    editor.dispatchEvent(new KeyboardEvent('keyup', { key: ch, keyCode: codePoint, which: codePoint, bubbles: true }));

    if (ch === ' ' || ch === ',' || ch === '.' || ch === '!' || ch === '?') {
      await sleep(randomDelay(55, 130));
    } else {
      await sleep(randomDelay(20, 55));
    }
  }

  async function setCaptionText(editor, caption) {
    if (!editor || !caption) return false;
    editor.click();
    editor.focus();
    await sleep(randomDelay(180, 320));

    try {
      document.execCommand('selectAll', false, null);
      await sleep(randomDelay(80, 150));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8, bubbles: true }));
      document.execCommand('delete', false, null);
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8, bubbles: true }));
      await sleep(randomDelay(140, 240));

      const chars = Array.from(caption);
      for (let i = 0; i < chars.length; i++) {
        // Keep focus on editor while typing
        if (document.activeElement !== editor && !editor.contains(document.activeElement)) {
          editor.focus();
        }
        await typeCharNaturally(editor, chars[i]);
        // Occasional brief human pause
        if (i > 0 && i % 22 === 0) {
          await sleep(randomDelay(100, 220));
        }
      }

      editor.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(randomDelay(250, 450));

      if ((editor.innerText || '').trim().length > 0) {
        return true;
      }
    } catch {
      // fallback below
    }

    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', caption);
      const pasteEvt = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEvt);
      await sleep(200);
      if ((editor.innerText || '').trim().length > 0) {
        return true;
      }
    } catch {
      // fallback below
    }

    editor.textContent = caption;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: caption }));
    return true;
  }

  async function executeUpload({ caption }) {
    if (window.location.pathname.includes('/login')) {
      return { ok: false, needLogin: true, error: 'Tài khoản TikTok chưa đăng nhập.' };
    }

    const popupWatcher = setInterval(() => {
      try {
        autoConfirmUploadPopups();
      } catch {
        // ignore
      }
    }, 700);

    try {
      autoConfirmUploadPopups();

      const fileInput = await waitForSelector(
        [
          'input[type="file"][accept*="video"]',
          'input[type="file"][accept*="mp4"]',
          'input[type="file"]'
        ],
        30000
      );

      if (!fileInput) {
        if (window.location.pathname.includes('/login')) {
          return { ok: false, needLogin: true, error: 'Tài khoản TikTok chưa đăng nhập.' };
        }
        return { ok: false, error: 'Không tìm thấy ô chọn file video trên TikTok Studio.' };
      }

      const videoFile = assembleFile();
      uploadBuffer.chunks = [];

      const dt = new DataTransfer();
      dt.items.add(videoFile);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));

      // Wait for caption editor to appear after file selection
      const editor = await waitForSelector(
        [
          'div[data-e2e="caption-input"] [contenteditable="true"]',
          '.public-DraftEditor-content[contenteditable="true"]',
          'div.DraftEditor-editorContainer [contenteditable="true"]',
          '[contenteditable="true"][role="textbox"]',
          'div[contenteditable="true"]'
        ],
        60000
      );

      if (!editor) {
        return { ok: false, error: 'Không tìm thấy ô nhập mô tả (caption) sau khi chọn video.' };
      }

      await sleep(1200);
      await setCaptionText(editor, caption);
      await sleep(800);

      // Wait for video upload/processing to finish and Post button to be enabled
      const postDeadline = Date.now() + 180000;
      let postBtn = null;
      while (Date.now() < postDeadline) {
        autoConfirmUploadPopups();
        postBtn = findPostButton();
        if (postBtn && isButtonEnabled(postBtn)) {
          break;
        }
        await sleep(1500);
      }

      if (!postBtn || !isButtonEnabled(postBtn)) {
        return { ok: false, error: 'Hết thời gian chờ nút Đăng (Post) khả dụng trên TikTok.' };
      }

      postBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await sleep(400);
      postBtn.click();
      await sleep(600);
      autoConfirmUploadPopups();

      // Wait for confirmation / redirect after clicking Post
      const initialUrl = window.location.href;
      const confirmDeadline = Date.now() + 45000;
      while (Date.now() < confirmDeadline) {
        autoConfirmUploadPopups();
        await sleep(1200);
        if (window.location.href !== initialUrl && !window.location.pathname.includes('/upload')) {
          return { ok: true, tiktokUrl: window.location.href };
        }
        const bodyText = (document.body?.innerText || '').toLowerCase();
        if (
          bodyText.includes('your video is being uploaded') ||
          bodyText.includes('video has been uploaded') ||
          bodyText.includes('manage your posts') ||
          bodyText.includes('video của bạn đang được tải lên') ||
          bodyText.includes('đã tải video lên') ||
          bodyText.includes('quản lý bài đăng')
        ) {
          return { ok: true, tiktokUrl: window.location.href };
        }
      }

      return { ok: true, tiktokUrl: window.location.href, note: 'Đã bấm Đăng (Post), hết thời gian chờ chuyển trang.' };
    } finally {
      clearInterval(popupWatcher);
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === 'UPTIKTOK_PING_TAB') {
      sendResponse({ ok: true, url: window.location.href });
      return true;
    }

    if (msg.type === 'UPTIKTOK_INIT_UPLOAD') {
      uploadBuffer = {
        filename: msg.filename || 'video.mp4',
        mimeType: msg.mimeType || 'video/mp4',
        totalChunks: Number(msg.totalChunks) || 0,
        totalBytes: Number(msg.totalBytes) || 0,
        chunks: [],
        metadata: msg.metadata || null
      };
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === 'UPTIKTOK_FILE_CHUNK') {
      uploadBuffer.chunks[msg.index] = msg.base64;
      sendResponse({ ok: true, received: msg.index + 1 });
      return true;
    }

    if (msg.type === 'UPTIKTOK_EXECUTE_UPLOAD') {
      executeUpload({ caption: msg.caption || '' })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    return false;
  });
})();
