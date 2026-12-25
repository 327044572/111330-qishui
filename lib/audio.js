/**
 * 音源解析：把歌曲详情里的 player_info 变成「可以下载的音频候选」。
 *
 * 每一档音质都带 CDN 直链；较高以上的档位在接口里都是 CENC 加密的：
 *   - encrypt_info.encrypt = true，encryption_method = cenc-aes-ctr；
 *   - spade_a 解出来就是 AES 密钥（见 spade.js），文件本身交给 cenc.js 解密。
 * 如果哪一档接口只给了明文（VOD 的 PlayInfoList），也认，直接下。
 *
 * 注意：CDN 直链不能带 Referer: qishui.com，会 403；UA 用 SDK 的就行。
 */

'use strict';

const { QUALITY_ORDER, QUALITY_LABEL, userError } = require('./protocol');
const { decryptSpadeA } = require('./spade');

// 车机 `/media/mget/` 被风控抹掉 player_info 时的免签名兜底：H5 SEO 曲目接口。
// 它给的是明文 m4a（最高约 260k），会员曲只有 30 秒试听，正好也能用来判断试听。
const SEO_ENDPOINT = 'https://beta-luna.douyin.com/luna/h5/seo_track';

const RANK = {};
QUALITY_ORDER.forEach((name, index) => { RANK[name] = index; });

function qualityLabel(name) {
  return QUALITY_LABEL[name] || name || '未知';
}

function rankOf(name) {
  return RANK[name] === undefined ? -1 : RANK[name];
}

/** video_model 既可能是对象也可能是 JSON 字符串 */
function parseModel(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch (e) {
    return null;
  }
}

/** 一条 video_list / PlayInfoList → 候选 */
function sourceOf(item, quality, fallback) {
  const meta = (item && item.video_meta) || {};
  const enc = (item && item.encrypt_info) || {};
  const q = String(meta.quality || quality || (fallback && fallback.quality) || '').toLowerCase();
  const url = String((item && (item.main_url || item.MainPlayUrl || item.backup_url || item.BackupPlayUrl)) || '');
  if (!url) return null;
  const encrypted = !!(enc.encrypt || enc.spade_a || (fallback && fallback.encrypted));
  const spadeA = String(enc.spade_a || (fallback && fallback.spade_a) || '');
  const codec = String(meta.codec_type || item.codec || item.Codec || (fallback && fallback.codec) || '').toLowerCase();
  return {
    quality: q,
    label: qualityLabel(q),
    bitrate: Number(meta.bitrate || item.bitrate || item.Bitrate || 0),
    size: Number(meta.size || item.size || item.Size || 0),
    codec,
    url,
    encrypted,
    spadeA,
    keyHex: encrypted && spadeA ? decryptSpadeA(spadeA) : '',
    sampleRate: String(meta.audio_sample_rate || '')
  };
}

function sortSources(list) {
  return list.slice().sort((a, b) => rankOf(b.quality) - rankOf(a.quality) || b.bitrate - a.bitrate);
}

function isEncryptedItem(item) {
  const enc = (item && item.encrypt_info) || {};
  return !!(enc.encrypt || enc.spade_a || item.PlayAuth || Number(item.Encrypt || 0) > 0);
}

/** H5 SEO 返回的 track_player → 明文音源候选（与 player_info 的结果同形） */
function sourcesFromSeo(body) {
  const player = body && body.track_player;
  const track = (body && body.seo_track && body.seo_track.track) || {};
  if (!player || !player.video_model) return null;
  const model = parseModel(player.video_model);
  const list = (model && Array.isArray(model.video_list)) ? model.video_list : [];
  const sources = [];
  for (const item of list) {
    if (!item || !item.main_url || isEncryptedItem(item)) continue;
    const meta = item.video_meta || {};
    const q = String(meta.quality || '').toLowerCase();
    sources.push({
      quality: q,
      label: qualityLabel(q),
      bitrate: Number(meta.bitrate || 0),
      size: Number(meta.size || 0),
      codec: String(meta.codec_type || '').toLowerCase(),
      url: String(item.main_url),
      encrypted: false,
      spadeA: '',
      keyHex: '',
      sampleRate: String(meta.audio_sample_rate || '')
    });
  }
  if (!sources.length) return null;

  const audition = track.audition_info || {};
  const previewInfo = track.preview || {};
  const auditionMs = Number(audition.duration_ms || previewInfo.duration || 0);
  const durationMs = Number(track.duration || (model && Math.round(Number(model.video_duration || 0) * 1000)) || 0);
  const preview = auditionMs > 0;
  const note = preview
    ? `接口只给了试听片段（${Math.round(auditionMs / 1000) || '?'} 秒 / 完整 ${Math.round(durationMs / 1000)} 秒）`
    : '';
  return { sources: sortSources(sources), durationMs, preview, note };
}

/** 用 H5 SEO 接口兜底取一首歌的音源；失败返回 null，由调用方继续报原来的错 */
async function seoSources(client, trackId) {
  const id = String(trackId || '');
  if (!/^\d{1,30}$/.test(id) || typeof client.webJson !== 'function') return null;
  try {
    const data = await client.webJson(`${SEO_ENDPOINT}?track_id=${encodeURIComponent(id)}&device_platform=web`);
    return sourcesFromSeo(data);
  } catch (e) {
    return null;
  }
}

/**
 * 解析一首歌的全部音源候选。
 * @param {object} client protocol.createClient
 * @param {object} trackEntity catalog.trackDetail 的返回值
 * @returns {Promise<{sources: object[], durationMs: number, preview: boolean, note: string}>}
 */
async function resolveSources(client, trackEntity) {
  const player = (trackEntity && trackEntity.player_info) || null;
  const base = (trackEntity && trackEntity.base_info) || {};
  const trackId = base.id || (trackEntity && trackEntity.id) || '';
  const fullDurationMs = Number(base.duration_ms || 0);

  let sources = [];
  let actualDurationMs = 0;
  let hasFull = false;
  const seen = new Set();
  const push = (one) => {
    if (!one || seen.has(one.url)) return;
    seen.add(one.url);
    sources.push(one);
  };

  const variants = ['full', 'preview'];
  for (const variant of variants) {
    const info = player && player[variant] && player[variant].video_model_info;
    if (!info) continue;
    if (variant === 'full') hasFull = true;
    const model = parseModel(info.video_model);
    if (model && Array.isArray(model.video_list)) {
      // 会员曲的 full 往往只有空壳，真正能下的是 preview，所以两边的时长都要记
      const dur = Math.round(Number(model.video_duration || 0) * 1000);
      if (dur && !actualDurationMs) actualDurationMs = dur;
      for (const item of model.video_list) {
        const meta = item && item.video_meta;
        if (!meta) continue;
        push(sourceOf(item, meta.quality));
      }
    }
    // 有的歌只给 VOD 的 PlayInfoList（明文），拉一次补上
    if (!sources.length && info.url_player_info) {
      try {
        const data = await client.rawJson(String(info.url_player_info));
        const vod = (data && data.Result && data.Result.Data) || (data && data.data) || null;
        const list = (vod && gallopAudioList(vod)) || [];
        for (const item of list) {
          push(sourceOf({
            main_url: item.MainPlayUrl,
            backup_url: item.BackupPlayUrl,
            video_meta: {
              quality: item.Quality,
              bitrate: item.Bitrate,
              size: item.Size,
              codec_type: item.Codec
            }
          }, item.Quality));
        }
      } catch (e) { /* 明文兜底拿不到就算了 */ }
    }
    if (sources.length) break;
  }

  // mget 的 player_info 被风控抹掉时，走 H5 SEO 接口兜底（明文，最高约 260k）
  if (!sources.length) {
    const seo = await seoSources(client, trackId);
    if (seo) {
      return {
        sources: seo.sources,
        durationMs: fullDurationMs || seo.durationMs,
        preview: seo.preview,
        note: seo.note
      };
    }
  }

  if (!sources.length) throw userError('这首歌没有可下载的音源（可能已下架或有版权限制）');
  sources = sortSources(sources);

  // 试听判定：接口下发的时长明显短于完整时长；连 full 都没给的基本就是会员曲，也只有试听
  let preview;
  if (fullDurationMs > 0 && actualDurationMs > 0) {
    preview = actualDurationMs + 2000 < fullDurationMs;
  } else {
    preview = !hasFull;
  }
  const note = preview
    ? `接口只给了试听片段（${Math.round(actualDurationMs / 1000) || '?'} 秒 / 完整 ${Math.round(fullDurationMs / 1000)} 秒）`
    : '';
  return { sources, durationMs: fullDurationMs || actualDurationMs, preview, note };
}

function gallopAudioList(vod) {
  if (Array.isArray(vod.PlayInfoList)) return vod.PlayInfoList;
  if (Array.isArray(vod.play_info_list)) return vod.play_info_list;
  return [];
}

/**
 * 选一档音源。
 * @param {object[]} sources resolveSources 的结果
 * @param {string} prefer 'auto' | 'medium' | 'higher' | 'highest' | 'lossless'
 * @returns {object|null}
 */
function pickSource(sources, prefer) {
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return null;
  const want = String(prefer || 'auto').toLowerCase();
  if (want && want !== 'auto') {
    // 要哪档就尽量给哪档，没有再往下退
    const target = rankOf(want);
    const usable = list.filter((s) => rankOf(s.quality) <= target).sort((a, b) => rankOf(b.quality) - rankOf(a.quality) || b.bitrate - a.bitrate);
    if (usable.length) return usable[0];
    return list[0];
  }
  // 自动：能解密的优先（无损 > 高 > 较高 > 标准），解不了密的明文档作为兜底
  const decryptable = list.filter((s) => !s.encrypted || s.keyHex);
  return (decryptable.length ? decryptable : list)[0];
}

module.exports = {
  resolveSources,
  pickSource,
  qualityLabel,
  rankOf,
  sortSources
};
