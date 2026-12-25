/**
 * 汽水音乐下载器（协议版）。
 *
 * 全流程走汽水音乐的车机协议（LunaOpenSDK）：搜索、歌曲详情、歌单、歌手都能直接查，
 * 音源由接口下发，最高能拿到无损 FLAC。
 *
 * 高音质档位的音频是 CENC（aes-ctr）加密的，插件里用 spade_a 解出密钥后本地解密
 * （lib/spade.js + lib/cenc.js），不需要安装客户端、不需要签名、也不需要登录。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const qishui = require('./lib/qishui');
const { decryptCenc } = require('./lib/cenc');

const APP_TITLE = '汽水音乐下载器';
const MAX_TRACKS_PER_RUN = 1000;
// CDN 直链不能带 qishui 的 Referer（会 403），UA 用 SDK 的就行
const AUDIO_UA = qishui.protocol.UA;

function testWebBase() {
  const raw = String(process.env.ZCODE_QISHUI_WEB_BASE || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u.origin;
  } catch (e) { /* ignore */ }
  return '';
}

function installTestRewrite(app) {
  const base = testWebBase();
  if (!base) return;
  const rewrite = (url) => {
    const s = String(url || '');
    if (s.startsWith(base)) return s;
    try {
      const u = new URL(s);
      if (/(^|\.)(qishui\.com|douyin\.com|douyinvod\.com|douyinpic\.com)$/i.test(u.hostname)) {
        return `${base}${u.pathname}${u.search}`;
      }
    } catch (e) { /* ignore */ }
    return s;
  };
  const origRequest = app.http.request.bind(app.http);
  app.http.request = (url, opts) => origRequest(rewrite(url), opts);
  if (typeof app.http.resolveRedirects === 'function') {
    const origResolve = app.http.resolveRedirects.bind(app.http);
    app.http.resolveRedirects = (url, opts) => origResolve(rewrite(url), opts);
  }
  const origDownloadAll = app.downloadAll.bind(app);
  app.downloadAll = (job, parts, opts) => origDownloadAll(
    job,
    (parts || []).map((p) => Object.assign({}, p, { url: rewrite(p.url) })),
    opts
  );
}

function userError(message) {
  return util.userError(message);
}

function baseNameOf(track) {
  const name = String((track && track.name) || '未命名歌曲').trim();
  const artist = String((track && track.artist) || '').trim();
  return util.sanitizeFilename(artist ? `${artist} - ${name}` : name, '汽水音乐');
}

const AUDIO_EXTS = ['flac', 'm4a', 'mp3'];

/** 已经下过（同名音频还在）就不再重复下载 */
function existingFile(dir, base, settings) {
  const names = settings.convertToMp3 ? ['mp3', 'flac', 'm4a'] : AUDIO_EXTS;
  for (const ext of names) {
    const file = path.join(dir, `${base}.${ext}`);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
    } catch (e) { /* 看下一个 */ }
  }
  return '';
}

function extOf(source) {
  if (source && source.encrypted && /flac/i.test(source.codec || '')) return 'flac';
  if (source && /flac/i.test(source.codec || '')) return 'flac';
  return 'm4a';
}

/**
 * 设备号（车机协议要求 19 位数字），第一次运行生成后固定。
 * 设置只接受 defaults 里声明过的键，所以 `deviceId` 必须写在下面的 settings 里；
 * 读不到就当场生成并写回去，避免设置文件缺失时每个接口都报「设备号不对」。
 */
function deviceOf(app) {
  let id = String(app.settings.all().deviceId || '');
  if (!qishui.protocol.isDeviceId(id)) {
    id = qishui.protocol.createDeviceId();
    app.settings.patch({ deviceId: id });
  }
  return id;
}

function ensureDevice(app) {
  deviceOf(app);
}

function hasSession(cookie) {
  return /(?:^|;\s*)(?:sessionid|sessionid_ss|sid_tt|sid_guard)=[^;\s]+/.test(String(cookie || ''));
}

/** 下载一首：解析音源 → 下载（加密的本地解密）→ 歌词/封面 → 可选转 mp3 */
async function downloadOne(app, job, item, settings) {
  const deviceId = deviceOf(app);
  const resolved = await qishui.sourcesOf(app.http, item.id, { deviceId, signal: job.signal });
  const detail = resolved.detail;
  const base = baseNameOf({ name: detail.name || item.name, artist: detail.artist || item.artist });
  const dir = settings.folderByPlaylist && item.playlist
    ? app.subDir(item.playlist)
    : app.downloadDir();

  const source = qishui.pickSource(resolved.sources, settings.quality);
  if (!source) throw userError('这首歌没有可下载的音源');

  // 会员曲接口一般只给 30~60 秒试听，设置里可以让它直接跳过
  if (settings.skipPreview && resolved.preview) {
    throw userError(`会员曲只给了试听片段，已按设置跳过（${resolved.note || '时长不完整'}）`);
  }

  job.update({
    title: base,
    cover: detail.cover || item.cover || '',
    text: resolved.preview ? `接口只给了试听片段，下载 ${source.label}` : `解析完成，准备下载 ${source.label}`,
    percent: 3
  });

  const old = settings.skipDownloaded ? existingFile(dir, base, settings) : '';
  if (old) {
    job.update({ percent: 100, text: '下载目录里已经有这个文件，跳过' });
    return { path: old, files: [old], size: 0 };
  }

  const files = [];
  const ext = extOf(source);
  let finalPath = path.join(dir, `${base}.${ext}`);
  const headers = { 'user-agent': AUDIO_UA };

  if (source.encrypted) {
    // 加密音源：先落到临时文件，再本地解密成正常 flac / m4a
    const tempPath = path.join(dir, `${base}.enc.part`);
    const saved = await app.downloadAll(job, [{
      url: source.url,
      filename: path.basename(tempPath),
      dir,
      headers
    }], {
      from: 3,
      to: settings.convertToMp3 ? 68 : 82,
      text: `下载中（${source.label}${source.bitrate ? ` ${Math.round(source.bitrate / 1000)}k` : ''}）`
    });
    job.throwIfCanceled();

    job.update({ text: '解密中', percent: settings.convertToMp3 ? 70 : 84 });
    if (!source.keyHex) throw userError('这首歌的加密密钥没能解出来，换一首或换个音质试试');
    let decrypted;
    try {
      const encrypted = fs.readFileSync(saved[0]);
      decrypted = decryptCenc(encrypted, source.keyHex);
    } catch (err) {
      try { fs.unlinkSync(saved[0]); } catch (e) { /* 删不掉就留着 */ }
      throw userError(`解密失败：${(err && err.message) || err}`);
    }
    finalPath = path.join(dir, `${base}.${decrypted.extension}`);
    fs.writeFileSync(finalPath, decrypted.buffer);
    try { fs.unlinkSync(saved[0]); } catch (e) { /* 删不掉就留着 */ }
    files.push(finalPath);
  } else {
    const saved = await app.downloadAll(job, [{
      url: source.url,
      filename: `${base}.${ext}`,
      dir,
      headers
    }], {
      from: 3,
      to: settings.convertToMp3 ? 68 : 90,
      text: '下载中'
    });
    job.throwIfCanceled();
    finalPath = saved[0];
    files.push(finalPath);
  }

  if (settings.saveLyrics && (detail.lrc || detail.txt)) {
    // lyricFormat：lrc = 只存带时间轴的 .lrc（播放器能跟着滚）；txt = 只存纯文本 .txt；both = 两种都存
    const format = ['txt', 'both'].includes(settings.lyricFormat) ? settings.lyricFormat : 'lrc';
    job.update({ text: '保存歌词', percent: settings.convertToMp3 ? 72 : 94 });
    if (format !== 'txt' && detail.lrc) {
      const lrcFile = path.join(dir, `${base}.lrc`);
      fs.writeFileSync(lrcFile, detail.lrc, 'utf8');
      files.push(lrcFile);
    }
    if (format !== 'lrc' && detail.txt) {
      const txtFile = path.join(dir, `${base}.txt`);
      fs.writeFileSync(txtFile, detail.txt, 'utf8');
      files.push(txtFile);
    }
  }

  if (settings.saveCover && detail.cover) {
    try {
      const coverFile = path.join(dir, `${base}.jpg`);
      await app.downloadAll(job, [{
        url: detail.cover,
        filename: `${base}.jpg`,
        dir,
        headers
      }], { from: settings.convertToMp3 ? 73 : 95, to: settings.convertToMp3 ? 75 : 98, text: '保存封面' });
      files.push(coverFile);
    } catch (err) {
      if (job.signal && job.signal.aborted) throw err;
      // 封面失败不影响音频
    }
  }

  if (settings.convertToMp3) {
    job.update({ text: '转成 mp3', percent: 78 });
    const mp3File = path.join(dir, `${base}.mp3`);
    try {
      await app.media.ffmpeg(
        ['-i', finalPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '320k', mp3File],
        {
          duration: resolved.durationMs ? resolved.durationMs / 1000 : 0,
          signal: job.signal,
          onProgress: (p) => {
            const ratio = p && typeof p.percent === 'number' ? p.percent / 100 : 0;
            job.update({ percent: 78 + 20 * Math.max(0, Math.min(1, ratio)) });
          }
        }
      );
    } catch (err) {
      if (err && err.code === 'TOOL_MISSING') throw err;
      if (job.signal.aborted) throw err;
      throw userError(`转 mp3 失败：${(err && err.message) || err}`);
    }
    try { fs.unlinkSync(finalPath); } catch (e) { /* 删不掉就留着 */ }
    files[0] = mp3File;
    finalPath = mp3File;
  }

  job.update({ percent: 100, text: resolved.preview ? '完成（试听片段）' : '完成' });
  let size = 0;
  try { size = fs.statSync(finalPath).size; } catch (e) { /* ignore */ }
  return { path: finalPath, files, size };
}

function startDownloads(app, payload) {
  const settings = app.settings.all();
  const wanted = (Array.isArray(payload && payload.tracks) ? payload.tracks : [])
    .filter((t) => t && /^\d{10,25}$/.test(String(t.id || '').trim()));
  const list = wanted.slice(0, MAX_TRACKS_PER_RUN);
  const dropped = wanted.length - list.length;
  if (!list.length) throw userError('还没有选中要下载的歌曲');
  if (settings.convertToMp3) {
    // 缺组件时直接抛 TOOL_MISSING，页面会自动弹「一键安装」
    app.requireTools(['ffmpeg']);
  }

  const limit = util.createLimiter(3);
  const jobs = [];
  let skipped = 0;
  for (const item of list) {
    // 先按解析到的信息算文件名；下载目录里已经有同名音频就不建任务，免得任务列表被「已完成」刷屏
    const dir = settings.folderByPlaylist && item.playlist
      ? app.subDir(item.playlist)
      : app.downloadDir();
    if (settings.skipDownloaded && existingFile(dir, baseNameOf(item), settings)) {
      skipped++;
      continue;
    }
    const job = app.jobs.start({
      title: baseNameOf(item),
      kind: 'audio',
      cover: item.cover || '',
      meta: { key: `qishui:${item.id}` }
    }, (j) => limit(async () => {
      j.throwIfCanceled();
      return downloadOne(app, j, item, settings);
    }));
    jobs.push(job);
  }
  return { jobs, count: jobs.length, skipped, dropped, limit: MAX_TRACKS_PER_RUN };
}

module.exports = createApp({
  title: APP_TITLE,
  page: 'ui/index.html',
  width: 1020,
  height: 720,
  minWidth: 880,
  minHeight: 600,
  hosts: ['douyin.com', 'qishui.com'],
  tools: ['ffmpeg'],
  settings: {
    deviceId: '',
    quality: 'auto',
    saveLyrics: true,
    lyricFormat: 'lrc',
    saveCover: false,
    convertToMp3: false,
    folderByPlaylist: true,
    skipDownloaded: true,
    skipPreview: false
  },
  setup(app) {
    installTestRewrite(app);
    ensureDevice(app);

    app.handle('qishui.parse', async (payload) => {
      const text = String((payload && payload.text) || '');
      try {
        return await qishui.parseInputs(app.http, text, { deviceId: deviceOf(app) });
      } catch (err) {
        throw userError(err && err.userFacing ? err.message : `解析失败：${(err && err.message) || err}`);
      }
    });

    app.handle('qishui.download', async (payload) => startDownloads(app, payload || {}));

    // 搜索：车机协议的真实搜索，歌曲 / 歌单 / 歌手一起返回
    app.handle('qishui.search', async (payload) => {
      const q = String((payload && payload.q) || '').trim();
      if (!q) throw userError('先输入要搜的歌名或歌手');
      try {
        return await qishui.search(app.http, q, { deviceId: deviceOf(app) });
      } catch (err) {
        throw userError(err && err.userFacing ? err.message : `搜索没成功：${(err && err.message) || err}`);
      }
    });

    // 把一条搜索结果打开成歌曲列表
    app.handle('qishui.open', async (payload) => {
      try {
        return await qishui.openItem(app.http, payload || {}, { deviceId: deviceOf(app) });
      } catch (err) {
        throw userError(err && err.userFacing ? err.message : `打开失败：${(err && err.message) || err}`);
      }
    });

    // 只看一眼这首有哪些音质档位（调试/界面提示用）
    app.handle('qishui.sources', async (payload) => {
      const id = String((payload && payload.id) || '').trim();
      const resolved = await qishui.sourcesOf(app.http, id, { deviceId: deviceOf(app) });
      return {
        detail: resolved.detail,
        preview: resolved.preview,
        note: resolved.note,
        sources: resolved.sources.map((s) => ({
          quality: s.quality,
          label: s.label,
          bitrate: s.bitrate,
          size: s.size,
          codec: s.codec,
          encrypted: s.encrypted
        }))
      };
    });

    // 账号互通：只用来在界面底部显示登录状态，下载本身不需要登录
    app.handle('me', async () => {
      if (!app.ctx.host.supports('membership:read')) return { loggedIn: false };
      return app.ctx.host.license.session();
    });
    if (app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      const off = app.ctx.host.on('license:changed', (event) => app.emit('license', event));
      app.onDispose(off);
    }
  }
});
