/**
 * 门面：把「协议」层面的事收在一起，main.js 只跟这里打交道。
 *
 *  - 解析用户粘贴的分享链接 / 歌曲 ID：单曲、歌单、专辑
 *  - 搜索：车机协议的真实搜索（歌曲 / 歌单 / 歌手）
 *  - 打开一条搜索结果
 *  - 解析一首歌的可下载音源（见 audio.js）
 *
 * 全部不需要登录、不需要签名、不需要安装任何客户端。
 */

'use strict';

const protocol = require('./protocol');
const catalog = require('./catalog');
const audio = require('./audio');
const share = require('./share');

/** 用 http + 设备号造一个协议客户端 */
function clientFor(http, options) {
  return protocol.createClient(http, { deviceId: options.deviceId, signal: options.signal });
}

function metaOfTrack(item) {
  return {
    kind: 'track',
    id: item.id,
    name: item.name,
    artist: item.artist,
    album: item.album,
    cover: item.cover,
    duration: item.duration,
    lrc: item.lrc || ''
  };
}

/**
 * 分享页只内嵌前一部分曲目（剩下的靠页面滚动加载），拿到歌单 ID 后用协议补全，
 * 免得用户以为歌单只有这么多、剩下的「解析不出来」。
 */
async function completePlaylist(client, parsed) {
  if (!parsed || parsed.kind !== 'playlist' || !parsed.id) return parsed;
  if (!parsed.count || parsed.count <= parsed.tracks.length) return parsed;
  try {
    const full = await catalog.playlistDetail(client, parsed.id, {});
    if (full.tracks.length <= parsed.tracks.length) return parsed;
    return Object.assign({}, full, {
      name: full.name === '未命名歌单' ? parsed.name : full.name,
      cover: full.cover || parsed.cover
    });
  } catch (e) {
    // 协议补全失败就还用分享页的结果（界面上会提示「页面只给出 N 首」）
    return parsed;
  }
}

/** 单曲：一律走车机接口拿完整信息（音源 + 歌词） */
async function trackItem(client, id) {
  const entity = await catalog.trackDetail(client, id);
  return metaOfTrack(catalog.detailOf(entity));
}

/**
 * 解析粘贴内容。
 * @param {object} http app.http
 * @param {string} text 用户粘贴的整段文案
 * @param {{deviceId: string, signal?: AbortSignal}} options
 */
async function parseInputs(http, text, options) {
  const o = options || {};
  const client = clientFor(http, o);
  const inputs = share.collectInputs(text);
  const items = [];
  const errors = [];
  if (!inputs.urls.length && !inputs.ids.length) {
    throw protocol.userError('没找到汽水音乐链接：在汽水音乐里点「分享 → 复制链接」，把整段文案粘进来就行');
  }

  const aborted = () => o.signal && o.signal.aborted;

  for (const id of inputs.ids) {
    if (aborted()) break;
    try {
      items.push(await trackItem(client, id));
    } catch (err) {
      errors.push({ url: id, message: protocol.describeError(err) });
    }
  }

  for (const url of inputs.urls) {
    if (aborted()) break;
    try {
      if (!share.isShareUrl(url)) {
        throw protocol.userError('只支持汽水音乐的分享链接（qishui.douyin.com 或 music.douyin.com/qishui/share/…）');
      }
      const ids = share.idsOfUrl(url);
      // 0. 短链本身不带 ID：先只解析跳转拿真实地址（不下载整页），后面就能直接走协议
      let linkIds = ids;
      if (!ids.trackId && !ids.playlistId && !ids.albumId) {
        const finalUrl = await share.resolveShareUrl(http, url, o.signal);
        if (finalUrl) linkIds = share.idsOfUrl(finalUrl);
      }
      // 1. 单曲链接：ID 有了就直接走协议（比分享页信息全）
      if (linkIds.trackId && !ids.playlistId && !linkIds.playlistId) {
        items.push(await trackItem(client, linkIds.trackId));
        continue;
      }
      // 2. 歌单链接：先用协议查，查不到再回落分享页
      if (linkIds.playlistId) {
        try {
          const pl = await catalog.playlistDetail(client, linkIds.playlistId, { signal: o.signal });
          if (pl.tracks.length) {
            items.push(pl);
            continue;
          }
        } catch (e) { /* 回落分享页 */ }
      }
      // 3. 专辑链接：协议有 /album/detail/，拿不到再用分享页兜底
      if (linkIds.albumId) {
        try {
          const album = await catalog.albumDetail(client, linkIds.albumId, { signal: o.signal });
          if (album.tracks.length) {
            items.push(album);
            continue;
          }
        } catch (e) { /* 回落分享页 */ }
      }
      // 4. 短链 / 其它分享页：解析 SSR 数据
      const parsed = await share.parseShareLink(http, url, o.signal);
      if (parsed.kind === 'track') {
        items.push(await trackItem(client, parsed.id));
        continue;
      }
      if (!parsed.tracks.length) {
        throw protocol.userError(parsed.kind === 'album' ? '这个专辑里没有可以下载的歌曲' : '这个歌单里没有可以下载的歌曲');
      }
      items.push(await completePlaylist(client, parsed));
    } catch (err) {
      errors.push({ url, message: protocol.describeError(err) });
    }
  }

  return { items, errors };
}

/** 搜索：歌曲 / 歌单 / 歌手一起给（接口一次只能搜一种，这里顺手都搜了） */
async function search(http, keyword, options) {
  const o = options || {};
  const q = String(keyword || '').trim();
  if (!q) throw protocol.userError('先输入要搜的歌名或歌手');
  const client = clientFor(http, o);
  const result = await catalog.search(client, q, { types: ['track', 'playlist', 'artist'], limit: 20 });
  return Object.assign({ q, searched: true }, result);
}

/** 把一条搜索结果打开成可以下载的条目 */
async function openItem(http, item, options) {
  const o = options || {};
  const type = String((item && item.type) || 'track');
  const id = String((item && item.id) || '').trim();
  if (!/^\d{10,25}$/.test(id)) throw protocol.userError('这条搜索结果的 ID 不对');
  const client = clientFor(http, o);
  if (type === 'track') return trackItem(client, id);
  if (type === 'playlist') {
    const pl = await catalog.playlistDetail(client, id, { ownerId: (item && item.ownerId) || '', signal: o.signal });
    if (!pl.tracks.length) throw protocol.userError('这个歌单里没有可以下载的歌曲');
    return pl;
  }
  if (type === 'artist') return catalog.artistDetail(client, id, { signal: o.signal });
  throw protocol.userError('这种搜索结果暂时打不开，换一个再试');
}

/** 一首歌的音源候选 */
async function sourcesOf(http, trackId, options) {
  const client = clientFor(http, options || {});
  const entity = await catalog.trackDetail(client, trackId);
  const detail = catalog.detailOf(entity);
  const resolved = await audio.resolveSources(client, entity);
  return Object.assign({ detail }, resolved);
}

module.exports = {
  clientFor,
  parseInputs,
  search,
  openItem,
  trackItem,
  sourcesOf,
  pickSource: audio.pickSource,
  qualityLabel: audio.qualityLabel,
  protocol,
  catalog,
  audio,
  share
};
