/**
 * 车机协议上的「目录」接口：搜索、歌曲详情、歌单、歌手。
 *
 * 全部走 protocol.platform()，拿到的 track_entity 里同时带着元信息（名字/歌手/专辑/封面/歌词）
 * 和播放信息（player_info：各音质档位、CDN 地址、加密参数），所以下载一首歌只要一次 mget。
 */

'use strict';

const { QUALITY_ORDER, QUALITY_LABEL, userError } = require('./protocol');

const MAX_TRACKS = 1000;

/**
 * 车机 `/media/mget/` 现在常被风控（risk_result=2）抹掉 player_info，
 * 但 `/search/`、歌单 / 专辑 / 歌手接口里带的同一份 track_entity 仍有完整播放信息。
 * 这里把见过的 player_info 按歌曲 ID 暂存一会儿，下载时 mget 没给就补上
 * （播放地址约 24 小时有效，缓存 20 分钟足够覆盖「搜索 → 勾选 → 下载」）。
 */
const PLAYER_CACHE_TTL_MS = 20 * 60 * 1000;
const PLAYER_CACHE_MAX = 1500;
const playerCache = new Map();

function rememberTrack(raw) {
  const t = raw && (raw.track_entity || (raw.entity && raw.entity.track) || raw.track || raw);
  if (!t) return;
  const id = cleanText((t.base_info || {}).id || t.id);
  const player = t.player_info;
  if (!id || !player) return;
  const hasInfo = (v) => !!(v && v.video_model_info);
  if (!hasInfo(player.full) && !hasInfo(player.preview)) return;
  if (playerCache.has(id)) playerCache.delete(id);
  playerCache.set(id, { player, at: Date.now() });
  while (playerCache.size > PLAYER_CACHE_MAX) playerCache.delete(playerCache.keys().next().value);
}

function cachedPlayer(id) {
  const one = playerCache.get(String(id || ''));
  if (!one) return null;
  if (Date.now() - one.at > PLAYER_CACHE_TTL_MS) {
    playerCache.delete(String(id || ''));
    return null;
  }
  return one.player;
}

function cleanText(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** 封面地址：urls[0] + uri + 尺寸后缀 */
function coverUrl(cover) {
  if (!cover) return '';
  const uri = String(cover.uri || '');
  if (/^https?:\/\//i.test(uri)) return uri.replace(/^http:\/\//i, 'https://');
  const base = Array.isArray(cover.urls) && cover.urls[0] ? String(cover.urls[0]) : '';
  if (!base || !uri) return '';
  return `${base}${uri}~c5_500x500.jpg`.replace(/^http:\/\//i, 'https://');
}

/** 统一一首歌给界面用的字段 */
function trackMeta(track) {
  const t = track || {};
  const base = t.base_info || {};
  const related = t.related_info || {};
  const display = t.display_info || {};
  const album = related.album_link || {};
  const artists = Array.isArray(related.artist_links) ? related.artist_links : [];
  const id = cleanText(base.id || t.id);
  return {
    id,
    name: cleanText(base.name) || cleanText(base.sub_name) || '未命名歌曲',
    artist: artists.map((a) => cleanText(a && a.name)).filter(Boolean).join(' / '),
    album: cleanText(album.name),
    cover: coverUrl(display.cover_url || related.album_cover),
    duration: Math.round(Number(base.duration_ms || 0) / 100) / 10,
    durationMs: Number(base.duration_ms || 0),
    artists: artists.map((a) => ({ id: cleanText(a && a.id), name: cleanText(a && a.name) })).filter((a) => a.name)
  };
}

/** 歌词：接口给的是逐字格式，转成标准 LRC */
function formatLrcTime(ms) {
  const n = Math.max(0, Number(ms) || 0);
  const minutes = Math.floor(n / 60000);
  const seconds = Math.floor((n % 60000) / 1000);
  const centis = Math.floor((n % 1000) / 10);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/** "[14690,6530]<0,210,0>故<210,200,0>事..." → [{ startMs, text }] */
function parseWordLyrics(content) {
  const lines = [];
  for (const raw of String(content || '').split(/\r?\n/)) {
    const one = raw.trim();
    if (!one) continue;
    const head = one.match(/^\[(\d+),(\d+)\](.*)$/);
    if (!head) {
      // 兼容普通 LRC 行
      const plain = one.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
      if (plain) {
        lines.push({
          startMs: Number(plain[1]) * 60000 + Math.round(Number(plain[2]) * 1000),
          text: cleanText(plain[3])
        });
      }
      continue;
    }
    const text = cleanText(head[3].replace(/<[^>]*>/g, ''));
    if (!text) continue;
    lines.push({ startMs: Number(head[1]), text });
  }
  return lines;
}

function lrcFromContent(content, meta) {
  const lines = parseWordLyrics(content);
  if (!lines.length) return '';
  const head = [];
  if (meta && meta.title) head.push(`[ti:${cleanText(meta.title)}]`);
  if (meta && meta.artist) head.push(`[ar:${cleanText(meta.artist)}]`);
  head.push('[by:汽水音乐]');
  return `${head.join('\n')}\n${lines.map((l) => `[${formatLrcTime(l.startMs)}]${l.text}`).join('\n')}\n`;
}

/** 纯文本歌词：只要正文，一句一行，不带时间轴/头部标签（给 .txt 用） */
function txtFromContent(content) {
  const lines = parseWordLyrics(content);
  if (!lines.length) return '';
  return `${lines.map((l) => l.text).join('\n')}\n`;
}

/** 歌词正文：只有中文歌词（翻译另存也无意义，取第一个可用的） */
function lyricTextOf(track) {
  const display = (track && track.display_info) || {};
  const info = display.lyric_info || {};
  const entity = info.lyric_entity || {};
  const content = String(entity.content || '').trim();
  if (content) return content;
  const translations = info.lang_translations || {};
  for (const key of Object.keys(translations)) {
    const one = translations[key];
    if (one && one.content) return String(one.content);
  }
  return '';
}

function dedupe(list, mapper) {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    let meta;
    try {
      meta = mapper(raw);
    } catch (e) {
      continue;
    }
    if (!meta || !meta.id || seen.has(meta.id)) continue;
    seen.add(meta.id);
    out.push(meta);
    if (out.length >= MAX_TRACKS) break;
  }
  return out;
}

function trackFromEntity(raw) {
  const one = raw || {};
  return trackMeta(one.track_entity || (one.entity && one.entity.track) || one.track || one);
}

/** 搜索结果分组：tracks / playlists / artists */
function normalizeSearch(data, type) {
  const groups = Array.isArray(data && data.result_groups) ? data.result_groups : [];
  const group = groups.find((g) => g && g.id === `${type}s`) || groups[0];
  const items = group && Array.isArray(group.data) ? group.data : [];
  const more = !!(group && group.has_more);
  if (type === 'track') {
    for (const item of items) rememberTrack(item);
    return {
      tracks: dedupe(items, (item) => trackFromEntity(item && item.entity)),
      hasMore: more
    };
  }
  if (type === 'playlist') {
    const playlists = dedupe(items, (item) => {
      const pl = (item && item.entity && item.entity.playlist) || {};
      const base = pl.base_info || {};
      return {
        id: cleanText(base.id),
        name: cleanText(base.title) || '未命名歌单',
        cover: coverUrl(pl.display_info && pl.display_info.url_cover),
        count: Number((pl.resource_cnt && pl.resource_cnt.track_cnt) || 0),
        ownerId: cleanText(base.owner_id)
      };
    });
    return { playlists, hasMore: more };
  }
  if (type === 'artist') {
    const artists = dedupe(items, (item) => {
      const ar = (item && item.entity && item.entity.artist) || {};
      const base = ar.base_info || {};
      return {
        id: cleanText(base.id),
        name: cleanText(base.name) || cleanText(base.simple_display_name) || '未知歌手',
        cover: coverUrl(base.url_avatar),
        count: Number(base.count_tracks || 0)
      };
    });
    return { artists, hasMore: more };
  }
  return { hasMore: more };
}

/**
 * 搜索。
 * @param {object} client protocol.createClient
 * @param {string} keyword
 * @param {{types?: string[], limit?: number, offset?: number}} options
 */
async function search(client, keyword, options) {
  const o = options || {};
  const q = cleanText(keyword);
  if (!q) return { tracks: [], playlists: [], artists: [], hasMore: false };
  const types = Array.isArray(o.types) && o.types.length ? o.types : ['track'];
  const limit = Math.max(1, Math.min(Number(o.limit) || 20, 50));
  const cursor = String(o.offset || 0);
  const searchId = client.searchId();
  const result = { tracks: [], playlists: [], artists: [], hasMore: false };
  for (const type of types) {
    const data = await client.platform('/search/', {
      q,
      cursor,
      search_id: searchId,
      from_search_id: searchId,
      search_method: 'input',
      search_type: type,
      search_scene: 'normal',
      scene_name: 'search',
      ab_param: '',
      last_viewed_media: {}
    });
    const one = normalizeSearch(data, type);
    if (one.tracks) result.tracks = one.tracks.slice(0, limit);
    if (one.playlists) result.playlists = one.playlists.slice(0, limit);
    if (one.artists) result.artists = one.artists.slice(0, limit);
    result.hasMore = result.hasMore || !!one.hasMore;
  }
  return result;
}

/** 歌曲详情（含播放信息、歌词） */
async function trackDetail(client, trackId) {
  const id = String(trackId || '').trim();
  if (!/^\d{10,25}$/.test(id)) throw userError('歌曲 ID 不对');
  const data = await client.platform('/media/mget/', {
    media_list: [{ id, type: 'track' }],
    card_context: {}
  });
  const list = Array.isArray(data.media_list) ? data.media_list : [];
  const found = list.find((item) => item && item.track_entity) || list[0];
  if (!found || !found.track_entity) throw userError('这首歌查不到（可能已下架）');
  const entity = found.track_entity;
  if (entity.player_info) {
    rememberTrack(entity);
  } else {
    // mget 被风控抹掉播放信息时，用搜索 / 歌单里见过的同一份 player_info 补上
    const cached = cachedPlayer(id);
    if (cached) entity.player_info = cached;
  }
  return entity;
}

/** 把 track_entity 变成「界面条目 + 歌词」 */
function detailOf(track) {
  const meta = trackMeta(track);
  const lyric = lyricTextOf(track);
  return Object.assign({}, meta, {
    lrc: lrcFromContent(lyric, { title: meta.name, artist: meta.artist }),
    txt: txtFromContent(lyric)
  });
}

/** 歌单详情：一页一页翻到够为止 */
async function playlistDetail(client, playlistId, options) {
  const o = options || {};
  const id = String(playlistId || '').trim();
  if (!/^\d{10,25}$/.test(id)) throw userError('歌单 ID 不对');
  const want = Math.max(1, Math.min(Number(o.count) || MAX_TRACKS, MAX_TRACKS));
  const tracks = [];
  let info = null;
  let cursor = '0';
  for (let page = 0; page < 100 && tracks.length < want; page += 1) {
    const data = await client.platform('/playlist/detail/', {
      playlist_id: id,
      owner_id: o.ownerId || '',
      count: 100,
      cursor,
      type: null
    }, { maxBytes: 24 * 1024 * 1024 });
    if (!info && data.playlist) info = data.playlist;
    const entities = Array.isArray(data.media_entities) ? data.media_entities : [];
    for (const one of entities) {
      if (tracks.length >= want) break;
      if (!one || one.media_type === 'video' || !one.track_entity) continue;
      rememberTrack(one);
      const meta = trackMeta(one.track_entity);
      if (meta.id) tracks.push(meta);
    }
    const next = String(data.next_cursor === undefined || data.next_cursor === null ? '' : data.next_cursor);
    if (!data.has_more || !next || next === cursor || !entities.length) break;
    cursor = next;
  }
  const base = (info && info.base_info) || {};
  const unique = dedupe(tracks, (t) => t);
  return {
    kind: 'playlist',
    id,
    name: cleanText(base.title) || '未命名歌单',
    cover: coverUrl(info && info.display_info && info.display_info.url_cover),
    count: Number((info && info.resource_cnt && info.resource_cnt.track_cnt) || unique.length),
    total: unique.length,
    ownerId: cleanText(base.owner_id || o.ownerId),
    tracks: unique
  };
}

/** 歌手：热门歌曲（artist/tracks 给的就是热门前 50 首） */
async function artistDetail(client, artistId, options) {
  const o = options || {};
  const id = String(artistId || '').trim();
  if (!/^\d{10,25}$/.test(id)) throw userError('歌手 ID 不对');
  let info = {};
  try {
    const data = await client.platform('/artist/detail/', { artist_id: id });
    const raw = data.artist_info || {};
    info = raw.base_info || raw;
  } catch (e) { /* 拿不到歌手资料不影响下歌 */ }
  const tracksData = await client.platform('/artist/tracks/', { artist_id: id, count: 50, cursor: '0' });
  const rawTracks = Array.isArray(tracksData.tracks) ? tracksData.tracks : [];
  for (const one of rawTracks) rememberTrack(one);
  const tracks = dedupe(rawTracks, (t) => trackMeta(t));
  if (!tracks.length) throw userError('这个歌手没有可以下载的歌曲');
  return {
    kind: 'playlist',
    id,
    name: `${cleanText(info.name) || '歌手'} 的歌曲`,
    cover: coverUrl(info.url_avatar),
    count: Number(info.count_tracks || tracks.length),
    total: tracks.length,
    tracks
  };
}

/** 专辑详情：车机接口有 /album/detail/（搜索页没有专辑入口，但链接里的专辑 ID 能用） */
async function albumDetail(client, albumId, options) {
  const o = options || {};
  const id = String(albumId || '').trim();
  if (!/^\d{10,25}$/.test(id)) throw userError('专辑 ID 不对');
  const data = await client.platform('/album/detail/', { album_id: id }, { maxBytes: 24 * 1024 * 1024 });
  const info = data.album_info || {};
  const base = info.base_info || {};
  const display = info.display || info.display_info || {};
  const artists = Array.isArray((info.related_info || {}).artists) ? info.related_info.artists : [];
  const rawTracks = Array.isArray(data.tracks) ? data.tracks : [];
  for (const one of rawTracks) rememberTrack(one);
  const tracks = dedupe(rawTracks, (t) => trackMeta(t));
  return {
    kind: 'album',
    id,
    name: cleanText(base.name) || '未命名专辑',
    artist: artists.map((a) => cleanText(a && a.name)).filter(Boolean).join(' / '),
    cover: coverUrl(display.url_cover) || (tracks[0] && tracks[0].cover) || '',
    count: Number(base.count_tracks) || tracks.length,
    total: tracks.length,
    tracks
  };
}

module.exports = {
  QUALITY_ORDER,
  QUALITY_LABEL,
  cleanText,
  coverUrl,
  trackMeta,
  detailOf,
  lyricTextOf,
  parseWordLyrics,
  lrcFromContent,
  txtFromContent,
  formatLrcTime,
  search,
  trackDetail,
  playlistDetail,
  artistDetail,
  albumDetail,
  trackFromEntity
};
