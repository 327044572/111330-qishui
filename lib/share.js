/**
 * 分享页兜底：车机接口没有「专辑」接口，专辑链接只能靠分享页的 SSR 数据；
 * 歌单链接如果接口查不到，也用分享页兜底。
 *
 * 分享页（music.douyin.com/qishui/share/*、qishui.douyin.com 短链）是手机 UA 打开的服务端渲染页面，
 * 页面里有一份 `_ROUTER_DATA = {...}` 的 JSON，够拿歌名、歌手、封面和曲目列表。
 * 音频地址不用它——车机接口给的更全、音质更高。
 */

'use strict';

const { cleanText, coverUrl, trackMeta } = require('./catalog');
const { userError } = require('./protocol');

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const REFERER = 'https://qishui.douyin.com/';
const PAGE_TIMEOUT = 20000;
const MAX_HTML = 8 * 1024 * 1024;
const MAX_INPUTS = 30;
const MAX_TRACKS = 1000;

const SHARE_TRACK = 'https://music.douyin.com/qishui/share/track?track_id=';
const SHARE_QUERY = '&hybrid_sdk_version=bullet&auto_play_bgm=1';
const SHARE_ALBUM = 'https://music.douyin.com/qishui/share/album?album_id=';
const READER_KEY = '_ROUTER_DATA';

/** 从用户粘贴的整段分享文案里取出链接和纯数字 ID */
function collectInputs(text) {
  const urls = [];
  const ids = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    const found = raw.match(/https?:\/\/[^\s"'<>，。！？、；：“”‘’（）【】《》]+/gi) || [];
    if (found.length) {
      for (const one of found) {
        const url = one.replace(/[),.;!?'"”’]+$/, '');
        if (!seen.has(url)) {
          seen.add(url);
          urls.push(url);
        }
      }
      continue;
    }
    const id = raw.match(/^\d{15,25}$/);
    if (id && !seen.has(id[0])) {
      seen.add(id[0]);
      ids.push(id[0]);
    }
  }
  return {
    urls: urls.slice(0, MAX_INPUTS),
    ids: ids.slice(0, MAX_INPUTS)
  };
}

function parseUrl(url) {
  try {
    return new URL(String(url));
  } catch (e) {
    return null;
  }
}

function isShareUrl(url) {
  const u = parseUrl(url);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'qishui.douyin.com') return true;
  if (host === 'music.douyin.com' && u.pathname.indexOf('/qishui/share/') === 0) return true;
  return false;
}

/** 分享链接里带的各类 ID */
function idsOfUrl(url) {
  const u = parseUrl(url);
  if (!u) return { trackId: '', playlistId: '', albumId: '' };
  return {
    trackId: String(u.searchParams.get('track_id') || '').trim(),
    playlistId: String(u.searchParams.get('playlist_id') || '').trim(),
    albumId: String(u.searchParams.get('album_id') || '').trim()
  };
}

function shareUrlForTrack(trackId) {
  return SHARE_TRACK + encodeURIComponent(String(trackId)) + SHARE_QUERY;
}

function shareUrlForAlbum(albumId) {
  return SHARE_ALBUM + encodeURIComponent(String(albumId));
}

async function fetchSharePage(http, url, signal) {
  const res = await http.request(String(url), {
    ua: MOBILE_UA,
    referer: REFERER,
    timeout: PAGE_TIMEOUT,
    maxBytes: MAX_HTML,
    responseType: 'text',
    signal
  });
  if (!res.ok) throw userError(`打不开分享页（HTTP ${res.status}）`);
  return { finalUrl: res.url || String(url), html: String(res.data || '') };
}

/** 从 key 开始读一个配平的 JSON 对象 */
function readBalanced(text, start) {
  const open = text[start];
  if (open !== '{' && open !== '[') return '';
  const stack = [open];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') stack.push(c);
    else if (c === '}' || c === ']') {
      const top = stack[stack.length - 1];
      if ((c === '}' && top !== '{') || (c === ']' && top !== '[')) return '';
      stack.pop();
      if (!stack.length) return text.slice(start, i + 1);
    }
  }
  return '';
}

function parseRouterData(html) {
  const text = String(html || '');
  const key = text.indexOf(READER_KEY);
  if (key < 0) return null;
  const eq = text.indexOf('=', key);
  if (eq < 0) return null;
  let start = eq + 1;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  let body = readBalanced(text, start);
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch (e) {
    // 页面里偶尔会出现 undefined / 转义问题，尽量兜一下
    body = body.replace(/:\s*undefined/g, ': null');
    try {
      return JSON.parse(body);
    } catch (e2) {
      return null;
    }
  }
}

function pickPage(router) {
  const data = (router && router.loaderData) || (router && router.data) || {};
  for (const key of Object.keys(data)) {
    const page = data[key];
    if (!page || typeof page !== 'object') continue;
    if (page.audioWithLyricsOption || page.track_id) return { kind: 'track', page };
    if (page.playlistInfo) return { kind: 'playlist', page };
    if (page.albumInfo) return { kind: 'album', page };
  }
  if (data.audioWithLyricsOption) return { kind: 'track', page: data };
  if (data.playlistInfo) return { kind: 'playlist', page: data };
  if (data.albumInfo) return { kind: 'album', page: data };
  return null;
}

/** 分享页里的 track 实体 → 统一 meta（分享页的字段是 album / artists） */
function trackFromShare(track) {
  const t = track || {};
  const album = t.album || {};
  return {
    id: cleanText(t.id),
    name: cleanText(t.name) || '未命名歌曲',
    artist: (Array.isArray(t.artists) ? t.artists : []).map((a) => cleanText(a && a.name)).filter(Boolean).join(' / '),
    album: cleanText(album.name),
    cover: coverUrl(album.url_cover),
    duration: Math.round(Number(t.duration || 0) / 100) / 10,
    durationMs: Number(t.duration || 0)
  };
}

function parseShareHtml(html) {
  const router = parseRouterData(html);
  const picked = pickPage(router);
  if (!picked) throw userError('分享页里没有找到数据，可能链接失效或页面改版了');

  if (picked.kind === 'playlist') {
    const page = picked.page;
    const info = page.playlistInfo || {};
    const tracks = [];
    const seen = new Set();
    for (const item of (Array.isArray(page.medias) ? page.medias : [])) {
      if (!item || item.type !== 'track') continue;
      const track = (item.entity || {}).track;
      if (!track || !track.id) continue;
      const meta = trackFromShare(track);
      if (!meta.id || seen.has(meta.id)) continue;
      seen.add(meta.id);
      tracks.push(meta);
      if (tracks.length >= MAX_TRACKS) break;
    }
    return {
      kind: 'playlist',
      id: cleanText(info.id),
      name: cleanText(info.title) || '未命名歌单',
      cover: coverUrl(info.url_cover),
      count: Number(info.count_tracks) || tracks.length,
      total: tracks.length,
      tracks
    };
  }

  if (picked.kind === 'album') {
    const page = picked.page;
    const info = page.albumInfo || {};
    const tracks = [];
    const seen = new Set();
    for (const t of (Array.isArray(page.trackList) ? page.trackList : [])) {
      const meta = trackFromShare(t);
      if (!meta.id || seen.has(meta.id)) continue;
      seen.add(meta.id);
      tracks.push(meta);
      if (tracks.length >= MAX_TRACKS) break;
    }
    return {
      kind: 'album',
      id: cleanText(info.id),
      name: cleanText(info.name) || '未命名专辑',
      artist: (Array.isArray(info.artists) ? info.artists : []).map((a) => cleanText(a && a.name)).filter(Boolean).join(' / '),
      cover: coverUrl(info.url_cover),
      count: tracks.length,
      total: tracks.length,
      tracks
    };
  }

  const page = picked.page;
  const aw = page.audioWithLyricsOption || {};
  const info = aw.trackInfo || {};
  const id = cleanText(aw.track_id || info.id || page.track_id);
  if (!id) throw userError('这个分享页里没有歌曲信息，请用「分享 → 复制链接」拿到的链接');
  const meta = trackMeta({ base_info: { id, name: aw.trackName || info.name, duration_ms: Number(aw.duration || 0) },
    related_info: { album_link: { name: (info.album || {}).name }, artist_links: [] },
    display_info: { cover_url: (info.album || {}).url_cover } });
  return {
    kind: 'track',
    id,
    name: cleanText(aw.trackName) || '未命名歌曲',
    artist: cleanText(aw.artistName),
    album: cleanText((info.album || {}).name),
    cover: meta.cover,
    duration: Number(aw.duration) || 0,
    durationMs: Number(aw.duration) || 0
  };
}

/**
 * 短链先只看 302 跳转，拿到真实地址（不下载整页）。
 * 短链本身不带 ID，解析出真实地址后就能直接走车机协议；拿不到时返回空串，由调用方回落整页解析。
 */
async function resolveShareUrl(http, url, signal) {
  if (!http || typeof http.resolveRedirects !== 'function') return '';
  try {
    const finalUrl = await http.resolveRedirects(String(url), {
      ua: MOBILE_UA,
      referer: REFERER,
      timeout: PAGE_TIMEOUT,
      signal
    });
    return String(finalUrl || '');
  } catch (e) {
    return '';
  }
}

/** 打开分享页解析（专辑/歌单兜底用） */
async function parseShareLink(http, url, signal) {
  const { finalUrl, html } = await fetchSharePage(http, url, signal);
  const ids = idsOfUrl(finalUrl);
  const parsed = parseShareHtml(html);
  if (parsed.kind === 'album' && !parsed.id) parsed.id = ids.albumId;
  if (parsed.kind === 'playlist' && !parsed.id) parsed.id = ids.playlistId;
  if (parsed.kind === 'track' && !parsed.id) parsed.id = ids.trackId;
  return parsed;
}

module.exports = {
  MOBILE_UA,
  REFERER,
  SHARE_ALBUM,
  MAX_INPUTS,
  collectInputs,
  isShareUrl,
  idsOfUrl,
  shareUrlForTrack,
  shareUrlForAlbum,
  fetchSharePage,
  resolveShareUrl,
  parseRouterData,
  parseShareHtml,
  parseShareLink,
  readBalanced
};
