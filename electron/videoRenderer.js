const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

let ffmpegDownloadPromise = null;

function verifyFfmpegExecutable(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  try {
    const res = spawnSync(binPath, ['-version'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Find FFmpeg binary path across macOS, Windows, and Linux.
 */
function findFfmpegExecutable(customPath) {
  if (customPath && customPath.trim()) {
    const trimmed = customPath.trim();
    if (fs.existsSync(trimmed) || verifyFfmpegExecutable(trimmed)) {
      return trimmed;
    }
  }

  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.cwd(), 'ffmpeg', 'ffmpeg.exe'),
          path.join(process.cwd(), 'ffmpeg', 'bin', 'ffmpeg.exe'),
          path.join(process.cwd(), 'ffmpeg.exe'),
          'C:\\ffmpeg\\bin\\ffmpeg.exe',
          'ffmpeg.exe'
        ]
      : [
          path.join(process.cwd(), 'ffmpeg', 'ffmpeg'),
          '/opt/homebrew/bin/ffmpeg',
          '/usr/local/bin/ffmpeg',
          '/usr/bin/ffmpeg',
          'ffmpeg'
        ];

  for (const p of candidates) {
    if (p === 'ffmpeg' || p === 'ffmpeg.exe') {
      if (verifyFfmpegExecutable(p)) return p;
    } else if (fs.existsSync(p) && verifyFfmpegExecutable(p)) {
      return p;
    }
  }

  return '';
}

function downloadFileWithRedirects(url, destPath, onProgress, maxRedirects = 8) {
  return new Promise((resolve, reject) => {
    const visit = (currentUrl, redirectsLeft) => {
      const mod = currentUrl.startsWith('https:') ? https : http;
      const req = mod.get(
        currentUrl,
        { headers: { 'User-Agent': 'VidNews-App/1.0' }, timeout: 30000 },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            if (redirectsLeft <= 0) {
              res.resume();
              reject(new Error('Quá nhiều redirect khi tải FFmpeg'));
              return;
            }
            const nextUrl = new URL(res.headers.location, currentUrl).toString();
            res.resume();
            visit(nextUrl, redirectsLeft - 1);
            return;
          }

          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode} khi tải FFmpeg`));
            return;
          }

          const totalBytes = Number(res.headers['content-length']) || 0;
          let downloaded = 0;
          let lastLoggedPct = -10;
          const fileStream = fs.createWriteStream(destPath);

          res.on('data', (chunk) => {
            downloaded += chunk.length;
            if (totalBytes > 0 && onProgress) {
              const pct = Math.floor((downloaded / totalBytes) * 100);
              if (pct >= lastLoggedPct + 15) {
                lastLoggedPct = pct;
                onProgress(pct, downloaded, totalBytes);
              }
            }
          });

          fileStream.on('finish', () => {
            fileStream.close(() => resolve());
          });
          fileStream.on('error', (err) => {
            try {
              fs.unlinkSync(destPath);
            } catch {
              // ignore
            }
            reject(err);
          });
          res.on('error', (err) => {
            fileStream.destroy();
            reject(err);
          });

          res.pipe(fileStream);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Hết thời gian kết nối khi tải FFmpeg'));
      });
      req.on('error', reject);
    };

    visit(url, maxRedirects);
  });
}

function findFileRecursive(dir, targetName) {
  if (!fs.existsSync(dir)) return '';
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isFile() && ent.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
    if (ent.isDirectory()) {
      const found = findFileRecursive(full, targetName);
      if (found) return found;
    }
  }
  return '';
}

function runCommandSync(cmd, args) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || `Mã lỗi ${res.status}`).trim());
  }
}

async function downloadFfmpegBinary(onLog) {
  const ffmpegDir = path.join(process.cwd(), 'ffmpeg');
  fs.mkdirSync(ffmpegDir, { recursive: true });

  if (process.platform === 'win32') {
    const targetExe = path.join(ffmpegDir, 'ffmpeg.exe');
    const archivePath = path.join(ffmpegDir, '_ffmpeg_download.zip');
    const extractDir = path.join(ffmpegDir, '_extract_tmp');
    const urls = [
      'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
    ];

    let downloadedOk = false;
    let lastErr = null;
    for (const url of urls) {
      try {
        onLog?.(`Không tìm thấy FFmpeg. Đang tải tự động từ ${url}...`, 'warn');
        await downloadFileWithRedirects(url, archivePath, (pct, got, total) => {
          const mbGot = (got / (1024 * 1024)).toFixed(1);
          const mbTotal = (total / (1024 * 1024)).toFixed(1);
          onLog?.(`Đang tải FFmpeg: ${pct}% (${mbGot}/${mbTotal} MB)...`, 'info');
        });
        downloadedOk = true;
        break;
      } catch (err) {
        lastErr = err;
        onLog?.(`Tải FFmpeg từ nguồn này thất bại (${err.message}), thử nguồn dự phòng...`, 'warn');
      }
    }

    if (!downloadedOk) {
      throw lastErr || new Error('Không thể tải FFmpeg từ các nguồn.');
    }

    onLog?.('Đang giải nén FFmpeg...', 'info');
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });

    try {
      runCommandSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
      ]);

      const foundExe = findFileRecursive(extractDir, 'ffmpeg.exe');
      if (!foundExe) {
        throw new Error('Không tìm thấy ffmpeg.exe trong gói đã giải nén.');
      }
      fs.copyFileSync(foundExe, targetExe);

      const foundProbe = findFileRecursive(extractDir, 'ffprobe.exe');
      if (foundProbe) {
        fs.copyFileSync(foundProbe, path.join(ffmpegDir, 'ffprobe.exe'));
      }
    } finally {
      fs.rmSync(archivePath, { force: true });
      fs.rmSync(extractDir, { recursive: true, force: true });
    }

    if (!verifyFfmpegExecutable(targetExe)) {
      throw new Error('File ffmpeg.exe tải về không chạy được.');
    }
    onLog?.(`Đã tải và cài đặt FFmpeg thành công: ${targetExe}`, 'info');
    return targetExe;
  }

  if (process.platform === 'darwin') {
    const targetBin = path.join(ffmpegDir, 'ffmpeg');
    const archivePath = path.join(ffmpegDir, '_ffmpeg_download.zip');
    onLog?.('Không tìm thấy FFmpeg. Đang tải tự động cho macOS...', 'warn');
    await downloadFileWithRedirects('https://evermeet.cx/ffmpeg/getrelease/zip', archivePath, (pct) => {
      onLog?.(`Đang tải FFmpeg: ${pct}%...`, 'info');
    });
    try {
      runCommandSync('unzip', ['-o', archivePath, '-d', ffmpegDir]);
      fs.chmodSync(targetBin, 0o755);
    } finally {
      fs.rmSync(archivePath, { force: true });
    }
    if (!verifyFfmpegExecutable(targetBin)) {
      throw new Error('File ffmpeg tải về cho macOS không chạy được.');
    }
    onLog?.(`Đã tải và cài đặt FFmpeg thành công: ${targetBin}`, 'info');
    return targetBin;
  }

  // Linux x64 fallback
  const targetBin = path.join(ffmpegDir, 'ffmpeg');
  const archivePath = path.join(ffmpegDir, '_ffmpeg_download.tar.xz');
  const extractDir = path.join(ffmpegDir, '_extract_tmp');
  onLog?.('Không tìm thấy FFmpeg. Đang tải tự động cho Linux...', 'warn');
  await downloadFileWithRedirects(
    'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz',
    archivePath,
    (pct) => {
      onLog?.(`Đang tải FFmpeg: ${pct}%...`, 'info');
    }
  );
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    runCommandSync('tar', ['-xf', archivePath, '-C', extractDir]);
    const foundBin = findFileRecursive(extractDir, 'ffmpeg');
    if (!foundBin) throw new Error('Không tìm thấy ffmpeg trong gói tar.xz.');
    fs.copyFileSync(foundBin, targetBin);
    fs.chmodSync(targetBin, 0o755);
  } finally {
    fs.rmSync(archivePath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  if (!verifyFfmpegExecutable(targetBin)) {
    throw new Error('File ffmpeg tải về cho Linux không chạy được.');
  }
  onLog?.(`Đã tải và cài đặt FFmpeg thành công: ${targetBin}`, 'info');
  return targetBin;
}

async function ensureFfmpegExecutable({ customPath = '', onLog } = {}) {
  const existing = findFfmpegExecutable(customPath);
  if (existing) {
    return existing;
  }

  if (!ffmpegDownloadPromise) {
    ffmpegDownloadPromise = downloadFfmpegBinary(onLog).finally(() => {
      ffmpegDownloadPromise = null;
    });
  }

  return ffmpegDownloadPromise;
}

/**
 * Parse SRT timestamp HH:MM:SS,mmm into milliseconds.
 */
function parseSrtTimeToMs(ts) {
  if (!ts || typeof ts !== 'string') return 0;
  const m = ts.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return 0;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  const ms = Number(m[4].padEnd(3, '0'));
  return h * 3600000 + min * 60000 + s * 1000 + ms;
}

function runFfmpeg(ffmpegBin, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg thoát với mã ${code}: ${stderr.slice(-400)}`));
    });
  });
}

/**
 * Build a smooth Ken Burns (zoom in/out, pan left/right/up/down) zoompan expression per scene index.
 */
function buildKenBurnsFilter(sceneIndex, totalFrames, width, height) {
  const d = Math.max(30, totalFrames);
  const upW = width * 2;
  const upH = height * 2;
  const effectIdx = sceneIndex % 6;

  let zpExpr;
  switch (effectIdx) {
    case 0: // Zoom in (center)
      zpExpr = `z='1+0.18*(on/${d})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
      break;
    case 1: // Pan left -> right
      zpExpr = `z='1.16':x='(iw-iw/zoom)*(on/${d})':y='(ih-ih/zoom)/2'`;
      break;
    case 2: // Zoom out (center)
      zpExpr = `z='1.18-0.18*(on/${d})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
      break;
    case 3: // Pan right -> left
      zpExpr = `z='1.16':x='(iw-iw/zoom)*(1-on/${d})':y='(ih-ih/zoom)/2'`;
      break;
    case 4: // Pan top -> bottom + slight zoom
      zpExpr = `z='1.12+0.06*(on/${d})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)*(on/${d})'`;
      break;
    default: // Pan bottom -> top + slight zoom
      zpExpr = `z='1.12+0.06*(on/${d})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)*(1-on/${d})'`;
      break;
  }

  return `scale=${upW}:${upH},zoompan=${zpExpr}:d=${d}:s=${width}x${height}:fps=30`;
}

/**
 * Split a scene sentence into short 2-3 word chunks with proportional timestamps matching voiceover duration.
 */
function splitTextIntoSubtitleChunks(text, totalDurationSec, wordsPerChunk = 3) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const words = clean.split(' ');
  const rawChunks = [];

  for (let i = 0; i < words.length; i += wordsPerChunk) {
    rawChunks.push(words.slice(i, i + wordsPerChunk).join(' '));
  }

  // Merge tiny 1-word trailing orphan into previous chunk if there are >= 2 chunks
  if (rawChunks.length >= 2 && rawChunks[rawChunks.length - 1].split(' ').length === 1) {
    const last = rawChunks.pop();
    rawChunks[rawChunks.length - 1] = `${rawChunks[rawChunks.length - 1]} ${last}`;
  }

  const weights = rawChunks.map((c) => Math.max(2, c.replace(/\s+/g, '').length + 2));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let cursor = 0;
  return rawChunks.map((chunkText, idx) => {
    const segDur =
      idx === rawChunks.length - 1
        ? Math.max(0.15, totalDurationSec - cursor)
        : (totalDurationSec * weights[idx]) / totalWeight;
    const startSec = cursor;
    const endSec = Math.min(totalDurationSec, cursor + segDur);
    cursor = endSec;
    return { text: chunkText, startSec, endSec };
  });
}

/**
 * Render a 1080x1920 vertical MP4 video from script.json + images/ in keywordDir,
 * optionally synced to an audio file's exact duration.
 */
async function renderVideoFromKeywordDir({
  keywordDir,
  ffmpegPath,
  width = 1080,
  height = 1920,
  audioPath = '',
  audioDurationSec = 0,
  bgMusicPath = '',
  bgMusicVolume = 0.06,
  scenePauseSec = 0.5,
  renderSubtitlePng,
  onLog
}) {
  const scriptJsonPath = path.join(keywordDir, 'script.json');
  if (!fs.existsSync(scriptJsonPath)) {
    throw new Error('Không tìm thấy script.json để tạo video.');
  }

  const scriptData = JSON.parse(fs.readFileSync(scriptJsonPath, 'utf8'));
  if (!scriptData.hasContent || !Array.isArray(scriptData.scenes) || scriptData.scenes.length === 0) {
    onLog?.(`Bỏ qua tạo video cho "${scriptData.keyword || keywordDir}" vì script.json rỗng.`, 'warn');
    return null;
  }

  const hasGlobalAudio = audioPath && fs.existsSync(audioPath);
  const hasPerSceneAudio = scriptData.scenes.some(
    (s) => s.audio && fs.existsSync(path.join(keywordDir, s.audio))
  );

  const rawDurations = scriptData.scenes.map((scene) => {
    if (Number(scene.durationSec) > 0.5) {
      return Number(scene.durationSec);
    }
    const startMs = parseSrtTimeToMs(scene.start);
    const endMs = parseSrtTimeToMs(scene.end);
    return Math.max(1.5, (endMs - startMs) / 1000 || 4);
  });

  const rawTotalSec = rawDurations.reduce((a, b) => a + b, 0);
  const pauseSec = Math.max(0, Number(scenePauseSec) || 0);
  const targetTotalSec =
    !hasPerSceneAudio && audioDurationSec > 1 ? Number(audioDurationSec) : rawTotalSec;
  const scaleFactor = rawTotalSec > 0 ? targetTotalSec / rawTotalSec : 1;
  const scaledDurations = rawDurations.map((d) => Math.max(0.8, d * scaleFactor));
  const totalWithPause =
    scaledDurations.reduce((a, b) => a + b, 0) + pauseSec * scriptData.scenes.length;

  const ffmpegBin = await ensureFfmpegExecutable({ customPath: ffmpegPath, onLog });
  const tmpDir = path.join(keywordDir, '_tmp_video');
  fs.mkdirSync(tmpDir, { recursive: true });

  const outputPath = path.join(keywordDir, 'video.mp4');
  const clipPaths = [];

  onLog?.(
    `Bắt đầu render video ${width}x${height} (${scriptData.scenes.length} đoạn, nghỉ ${pauseSec}s/cảnh, tổng ${totalWithPause.toFixed(1)}s${hasPerSceneAudio ? ' + audio từng phân đoạn' : hasGlobalAudio ? ' + audio Kokoro' : ''})...`
  );

  try {
    for (let i = 0; i < scriptData.scenes.length; i++) {
      const scene = scriptData.scenes[i];
      const voiceDurationSec = scaledDurations[i];
      const clipDurationSec = voiceDurationSec + pauseSec;

      const imgPath = scene.image ? path.join(keywordDir, scene.image) : null;
      const hasImg = imgPath && fs.existsSync(imgPath);

      // Split scene text into dynamic 2-3 word chunks that jump in sync with the voiceover
      const subChunks = [];
      if (renderSubtitlePng && scene.text) {
        const chunks = splitTextIntoSubtitleChunks(scene.text, voiceDurationSec, 3);
        for (let k = 0; k < chunks.length; k++) {
          const chunk = chunks[k];
          const subPngPath = path.join(tmpDir, `sub_${i}_${k}.png`);
          try {
            await renderSubtitlePng(chunk.text, subPngPath, width);
            if (fs.existsSync(subPngPath) && fs.statSync(subPngPath).size > 8) {
              subChunks.push({
                path: subPngPath,
                startSec: chunk.startSec,
                endSec: chunk.endSec
              });
            }
          } catch {
            // ignore chunk render error
          }
        }
      }

      const clipPath = path.join(tmpDir, `scene_${String(i).padStart(3, '0')}.mp4`);
      const totalFrames = Math.max(24, Math.round(clipDurationSec * 30));
      const kenBurns = buildKenBurnsFilter(i, totalFrames, width, height);
      const sceneAudioPath = scene.audio ? path.join(keywordDir, scene.audio) : '';
      const hasThisSceneAudio = hasPerSceneAudio && sceneAudioPath && fs.existsSync(sceneAudioPath);
      const args = ['-y'];

      if (hasImg) {
        args.push('-i', imgPath);
      } else {
        args.push('-f', 'lavfi', '-t', clipDurationSec.toFixed(3), '-i', `color=c=#0f172a:s=${width}x${height}:r=30`);
      }

      for (const ch of subChunks) {
        args.push('-f', 'image2', '-loop', '1', '-t', clipDurationSec.toFixed(3), '-i', ch.path);
      }

      if (hasPerSceneAudio) {
        if (hasThisSceneAudio) {
          args.push('-i', sceneAudioPath);
        } else {
          args.push('-f', 'lavfi', '-t', clipDurationSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
        }
      }

      const audioInputIdx = 1 + subChunks.length;
      const filterParts = [];
      let currentLabel = 'base';

      if (hasImg) {
        filterParts.push(
          `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:5[bg]`,
          `[0:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
          `[bg][fg]overlay=(W-w)/2:(H-h)/2,${kenBurns}[base]`
        );
      } else {
        filterParts.push(`[0:v]null[base]`);
      }

      for (let k = 0; k < subChunks.length; k++) {
        const ch = subChunks[k];
        const inputIdx = 1 + k;
        const nextLabel = `sub${k}`;
        filterParts.push(
          `[${currentLabel}][${inputIdx}:v]overlay=0:H-h:enable='between(t,${ch.startSec.toFixed(3)},${ch.endSec.toFixed(3)})'[${nextLabel}]`
        );
        currentLabel = nextLabel;
      }

      filterParts.push(`[${currentLabel}]setsar=1,format=yuv420p[vout]`);
      if (hasPerSceneAudio && hasThisSceneAudio && pauseSec > 0) {
        filterParts.push(`[${audioInputIdx}:a]apad=pad_dur=${pauseSec.toFixed(3)}[aout]`);
      }
      const filterComplex = filterParts.join(';');

      args.push('-filter_complex', filterComplex, '-map', '[vout]');
      if (hasPerSceneAudio) {
        const audioMap = hasThisSceneAudio && pauseSec > 0 ? '[aout]' : `${audioInputIdx}:a:0`;
        args.push('-map', audioMap, '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2');
      }

      args.push(
        '-t',
        clipDurationSec.toFixed(3),
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        clipPath
      );

      await runFfmpeg(ffmpegBin, args);
      clipPaths.push(clipPath);
    }

    const concatListPath = path.join(tmpDir, 'concat.txt');
    const concatContent = clipPaths
      .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(concatListPath, concatContent, 'utf8');

    const hasBgMusic = Boolean(bgMusicPath && fs.existsSync(bgMusicPath));
    const preMusicOutput = hasBgMusic ? path.join(tmpDir, 'merged_voice.mp4') : outputPath;

    if (!hasPerSceneAudio && hasGlobalAudio) {
      await runFfmpeg(ffmpegBin, [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-i',
        audioPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        preMusicOutput
      ]);
    } else {
      await runFfmpeg(ffmpegBin, [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        preMusicOutput
      ]);
    }

    if (hasBgMusic) {
      const vol = Number(bgMusicVolume) || 0.06;
      const hasVoice = hasPerSceneAudio || hasGlobalAudio;
      onLog?.(`Đang trộn nhạc nền (${Math.round(vol * 100)}%): ${path.basename(bgMusicPath)}...`);

      if (hasVoice) {
        await runFfmpeg(ffmpegBin, [
          '-y',
          '-i',
          preMusicOutput,
          '-stream_loop',
          '-1',
          '-i',
          bgMusicPath,
          '-filter_complex',
          `[0:a]volume=1.0[voice];[1:a]volume=${vol.toFixed(3)}[bgm];[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
          '-map',
          '0:v:0',
          '-map',
          '[aout]',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outputPath
        ]);
      } else {
        await runFfmpeg(ffmpegBin, [
          '-y',
          '-i',
          preMusicOutput,
          '-stream_loop',
          '-1',
          '-i',
          bgMusicPath,
          '-filter_complex',
          `[1:a]volume=${vol.toFixed(2)}[aout]`,
          '-map',
          '0:v:0',
          '-map',
          '[aout]',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-shortest',
          '-movflags',
          '+faststart',
          outputPath
        ]);
      }
    }

    onLog?.(`Đã xuất video ${width}x${height} thành công: ${outputPath}`, 'info');
    return outputPath;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

module.exports = {
  findFfmpegExecutable,
  verifyFfmpegExecutable,
  ensureFfmpegExecutable,
  renderVideoFromKeywordDir
};
