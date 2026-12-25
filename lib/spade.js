/**
 * spade_a 解码：接口凡是加密音源都会带回一段 spade_a，解出来才是 CENC 的 AES-128 密钥（16 字节，十六进制）。
 *
 * 算法是官方 native 模块（device.node 的 decodeSpade）的纯 JS 复刻，
 * 由一串「位计数 + 异或」的混淆还原；解不出就返回空串，由上层回落到其它音质。
 */

'use strict';

function bitCount(value) {
  let current = value;
  current -= (current >> 1) & 0x55555555;
  current = (current & 0x33333333) + ((current >> 2) & 0x33333333);
  return (((current + (current >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
}

function decodeBase36(charCode) {
  if (charCode >= 48 && charCode <= 57) return charCode - 48;
  if (charCode >= 97 && charCode <= 122) return charCode - 97 + 10;
  return 0xff;
}

function decryptSpadeInner(spadeKey) {
  const result = Buffer.from(spadeKey);
  const working = Buffer.alloc(spadeKey.length + 2);
  working[0] = 0xfa;
  working[1] = 0x55;
  spadeKey.copy(working, 2);

  for (let index = 0; index < result.length; index += 1) {
    let value = (spadeKey[index] ^ working[index]) - bitCount(index) - 21;
    while (value < 0) value += 0xff;
    result[index] = value & 0xff;
  }
  return result;
}

function decryptSpade(spadeKeyBytes) {
  if (!Buffer.isBuffer(spadeKeyBytes) || spadeKeyBytes.length < 3) return '';
  const paddingLength = (spadeKeyBytes[0] ^ spadeKeyBytes[1] ^ spadeKeyBytes[2]) - 48;
  if (paddingLength < 0 || spadeKeyBytes.length < paddingLength + 2) return '';

  const innerInput = spadeKeyBytes.subarray(1, spadeKeyBytes.length - paddingLength);
  const tempBuffer = decryptSpadeInner(innerInput);
  if (!tempBuffer.length) return '';

  const skipBytes = decodeBase36(tempBuffer[0]);
  const decodedMessageLength = spadeKeyBytes.length - paddingLength - 2;
  const endIndex = 1 + decodedMessageLength - skipBytes;
  if (endIndex > tempBuffer.length || endIndex <= 1) return '';
  return tempBuffer.subarray(1, endIndex).toString('utf8');
}

/** spade_a（base64）→ 密钥十六进制串；失败返回 '' */
function decryptSpadeA(spadeA) {
  try {
    const raw = String(spadeA || '').trim();
    if (!raw) return '';
    // 有的接口直接给十六进制，那就原样用
    if (/^[0-9a-f]{32}$/i.test(raw)) return raw.toLowerCase();
    return decryptSpade(Buffer.from(raw, 'base64'));
  } catch (e) {
    return '';
  }
}

module.exports = { decryptSpade, decryptSpadeA };
