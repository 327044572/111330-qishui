/**
 * 汽水音乐车机协议（LunaOpenSDK）底座。
 *
 * 这是目前唯一「纯 HTTP、不需要客户端签名、不需要安装任何程序」的可用通道：
 *   - 用固定的车载 SDK 公共参数 + 随机 19 位车机 ID 换一个公开 client_token；
 *   - 所有业务接口走 open.douyin.com/api/luna/v1/platform/<path>，带上 client_token 就能用；
 *   - 音频地址由接口下发，CDN 直链可以直接下载。
 *
 * 返回的响应里 err_no 非 0 就是出错（常见 28001008 = token 过期，会自动换一次）。
 */

'use strict';

const crypto = require('crypto');

const UA = 'LunaOpenSDK/1.0.10';
const PREFIX = '/api/luna/v1/platform';
const TOKEN_URL = `https://open.qishui.com${PREFIX}/client/token/get/`;
const API_URL = `https://open.douyin.com${PREFIX}`;
const REFERER = 'https://www.qishui.com/';

const COMMON = {
  aid: '765213',
  app_id: '765213',
  app_name: 'byte_autoservice_lite',
  version_code: '100010',
  version_name: '1.0.10',
  channel: 'bydSong',
  sdk_aid: '753999',
  caller_name: 'luna_open_sdk',
  sdk_version_code: '100000100',
  sdk_version_name: '0.0.1',
  sdk_channel: 'Test',
  vehicle_type: 'BYD',
  device_brand: 'BYD',
  device_type: 'BYD',
  device_platform: 'android',
  resolution: '1920x1080',
  os_version: '13',
  ac: 'wifi'
};

// 音质档位：从低到高（接口里的名字）
const QUALITY_ORDER = ['medium', 'higher', 'highest', 'lossless', 'hi_res'];
const QUALITY_LABEL = {
  medium: '标准',
  higher: '较高',
  highest: '高',
  lossless: '无损',
  hi_res: 'Hi-Res'
};

function isDeviceId(value) {
  return /^\d{19}$/.test(String(value || ''));
}

/** 车机 ID：19 位数字，第一次运行生成后固定 */
function createDeviceId() {
  const high = crypto.randomBytes(8).readBigUInt64BE() % 9000000000000000000n;
  return (high + 1000000000000000000n).toString();
}

function paramsOf(deviceId) {
  return new URLSearchParams(Object.assign({}, COMMON, {
    device_id: deviceId,
    did: deviceId,
    iid: deviceId,
    vehicle_id: `qishui-${deviceId}`,
    _timestamp: String(Math.floor(Date.now() / 1000)),
    _nonce: String(crypto.randomBytes(2).readUInt16BE())
  })).toString();
}

function userError(message) {
  const err = new Error(message);
  err.userFacing = true;
  return err;
}

function upstreamError(code, message) {
  const err = new Error(message || `汽水音乐接口返回 ${code}`);
  err.code = 'QISHUI_UPSTREAM';
  err.upstreamCode = String(code);
  return err;
}

/** 把接口错误变成给用户看的话 */
function describeError(err) {
  const code = String((err && err.upstreamCode) || '');
  if (code === '28001003' || code === '28001007' || code === '28001008') {
    return '汽水音乐接口拒绝了这次请求，稍后再试一次';
  }
  if (code === '10007') return '汽水音乐接口需要登录（这首歌可能需要会员），换一首试试';
  if (err && err.userFacing) return err.message;
  return (err && err.message) || '汽水音乐接口出错了';
}

/**
 * @param {object} http kit 的 app.http
 * @param {{deviceId: string, signal?: AbortSignal}} options
 */
function createClient(http, options) {
  const deviceId = String((options && options.deviceId) || '');
  if (!isDeviceId(deviceId)) throw userError('设备号不对');
  const signal = options && options.signal;

  let token = '';
  let tokenAt = 0;

  async function json(url, opts) {
    const o = opts || {};
    const baseHeaders = o.referer === false ? {} : { referer: REFERER };
    const res = await http.request(url, {
      method: o.method || 'GET',
      headers: Object.assign(baseHeaders, o.headers || {}),
      json: o.body,
      body: o.rawBody,
      ua: UA,
      timeout: o.timeout || 25000,
      maxBytes: o.maxBytes || 16 * 1024 * 1024,
      signal: signal || o.signal
    });
    if (!res || !res.ok) {
      const status = (res && res.status) || 0;
      const err = new Error(status ? `汽水音乐接口 HTTP ${status}` : '连不上汽水音乐接口');
      err.code = 'QISHUI_HTTP';
      err.status = status;
      throw err;
    }
    let data = res.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (e) {
        throw new Error('汽水音乐接口返回的不是 JSON');
      }
    }
    if (!data || typeof data !== 'object') throw new Error('汽水音乐接口没有返回数据');
    const code = Number(data.err_no === undefined ? (data.data && data.data.error_code) || 0 : data.err_no);
    if (code) {
      const msg = data.err_msg || (data.data && data.data.error_msg) || '';
      throw upstreamError(code, msg ? `汽水音乐接口返回：${msg}` : '');
    }
    return data;
  }

  async function getToken(force) {
    if (!force && token && Date.now() - tokenAt < 30 * 60 * 1000) return token;
    const url = `${TOKEN_URL}?${paramsOf(deviceId)}&trigger_type=${force ? 'refresh' : 'cold_start'}`;
    const data = await json(url);
    const value = String((data && data.client_token) || '');
    if (!value) throw new Error('没拿到汽水音乐的访问许可（client_token）');
    token = value;
    tokenAt = Date.now();
    return token;
  }

  /** 调业务接口：POST，公共参数在 query，业务参数在 body */
  async function platform(path, body, opts) {
    const payload = Object.assign({}, body || {}, { common_params: {} });
    const call = async (accessToken) => json(
      `${API_URL}${path}?${paramsOf(deviceId)}`,
      {
        method: 'POST',
        headers: Object.assign({ 'access-token': accessToken }, (opts && opts.headers) || {}),
        body: payload,
        maxBytes: (opts && opts.maxBytes) || 16 * 1024 * 1024,
        timeout: (opts && opts.timeout) || 25000
      }
    );
    let result = await call(await getToken());
    const inner = result && result.data;
    if (!inner || typeof inner !== 'object') throw new Error('汽水音乐接口返回的数据不完整');
    return inner;
  }

  /** 拉任意外部 JSON（比如 VOD 的 url_player_info），只做普通的 GET */
  async function rawJson(url) {
    return json(String(url), { maxBytes: 8 * 1024 * 1024, referer: false });
  }

  /** 拉 H5 页面接口（SEO 曲目详情等），用浏览器 UA + 网页 Referer */
  async function webJson(url) {
    return json(String(url), {
      maxBytes: 16 * 1024 * 1024,
      timeout: 20000,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        referer: 'https://music.douyin.com/'
      }
    });
  }

  return {
    deviceId,
    platform,
    rawJson,
    webJson,
    getToken,
    REFERER,
    UA,
    searchId: () => crypto.randomUUID()
  };
}

module.exports = {
  UA,
  REFERER,
  PREFIX,
  COMMON,
  QUALITY_ORDER,
  QUALITY_LABEL,
  isDeviceId,
  createDeviceId,
  createClient,
  describeError,
  userError
};
