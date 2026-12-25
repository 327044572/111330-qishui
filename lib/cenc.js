/**
 * CENC（cenc-aes-ctr）解密的纯 JS 实现。
 *
 * 汽水音乐的高音质音源（较高 / 高 / 无损）下发的都是加密过的 MP4：
 *   - MP4 里音轨描述是 enca 而不是 mp4a，sample 全被 AES-128-CTR 按「每 sample 一个 IV」加密；
 *   - IV 在 moov 里的 senc box 里，sample 大小在 stsz，音频数据在 mdat；
 *   - 无损档实际是 FLAC，元信息塞在 stsd 下的 dfLa box 里，需要拼成 fLaC 文件头。
 *
 * 解密后用 ffmpeg 或播放器都能直接播（m4a / flac）。
 */

'use strict';

const crypto = require('crypto');

function emptyBox() {
  return { size: 0, type: '', offset: 0, data: Buffer.alloc(0) };
}

/** 读一个 box；size=1 时用 64 位 largesize，size=0 表示一直到末尾 */
function readBox(buffer, offset, end) {
  if (!Buffer.isBuffer(buffer) || offset + 8 > end) return emptyBox();
  let size = buffer.readUInt32BE(offset);
  const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return emptyBox();
    const big = buffer.readBigUInt64BE(offset + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return emptyBox();
    size = Number(big);
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < header || offset + size > end) return emptyBox();
  return {
    size,
    type,
    offset,
    header,
    data: buffer.subarray(offset + header, offset + size)
  };
}

function findBox(buffer, type, offset, end) {
  const stop = end === undefined ? buffer.length : end;
  let position = offset || 0;
  while (position + 8 <= stop) {
    const box = readBox(buffer, position, stop);
    if (!box.size) break;
    if (box.type === type) return box;
    position += box.size;
  }
  return emptyBox();
}

function parseStsz(data) {
  if (data.length < 12) throw new Error('stsz 数据不完整');
  const fixed = data.readUInt32BE(4);
  const count = data.readUInt32BE(8);
  if (fixed !== 0) return Array.from({ length: count }, () => fixed);
  if (data.length < 12 + count * 4) throw new Error('stsz 数据不完整');
  const sizes = [];
  for (let i = 0; i < count; i += 1) sizes.push(data.readUInt32BE(12 + i * 4));
  return sizes;
}

/** senc：每 sample 一个 8 字节 IV（senc 的 flags 带 bit1 时后面还有 subsample 信息，跳过） */
function parseSenc(data) {
  if (data.length < 8) throw new Error('senc 数据不完整');
  const flags = data.readUIntBE(0, 3) & 0xffffff;
  const count = data.readUInt32BE(4);
  const ivs = [];
  let position = 8;
  for (let i = 0; i < count; i += 1) {
    if (position + 8 > data.length) throw new Error('senc 数据不完整');
    const iv = Buffer.alloc(16);
    data.copy(iv, 0, position, position + 8);
    position += 8;
    if (flags & 0x2) {
      if (position + 2 > data.length) throw new Error('senc 子样本信息不完整');
      const entries = data.readUInt16BE(position);
      position += 2 + entries * 6;
    }
    ivs.push(iv);
  }
  return ivs;
}

/** stsd 里找 dfLa（FLAC 元信息） */
function findFlacMetadata(stsdData) {
  const marker = Buffer.from('dfLa', 'ascii');
  const index = stsdData.indexOf(marker);
  if (index < 4) return Buffer.alloc(0);
  const boxSize = stsdData.readUInt32BE(index - 4);
  const start = index + 4;
  const end = Math.min(index - 4 + boxSize, stsdData.length);
  if (end <= start) return Buffer.alloc(0);
  return stsdData.subarray(start, end);
}

function replaceEnca(buffer, start, end) {
  const target = Buffer.from('enca', 'ascii');
  const replacement = Buffer.from('mp4a', 'ascii');
  for (let i = start; i + 4 <= end; i += 1) {
    if (buffer.subarray(i, i + 4).equals(target)) {
      replacement.copy(buffer, i);
      return true;
    }
  }
  return false;
}

function aesCtrDecrypt(key, iv, data) {
  if (!data.length) return Buffer.alloc(0);
  const decipher = crypto.createDecipheriv('aes-128-ctr', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/**
 * 解密一个加密音源。
 * @param {Buffer} encrypted 下载到的完整文件
 * @param {string} keyHex spade_a 解出的 32 位十六进制密钥
 * @returns {{buffer: Buffer, extension: 'flac'|'m4a', isFlac: boolean, samples: number}}
 */
function decryptCenc(encrypted, keyHex) {
  if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error('音源文件是空的');
  if (!/^[0-9a-f]{32}$/i.test(String(keyHex || ''))) throw new Error('解密密钥不对');
  const key = Buffer.from(keyHex, 'hex');

  const moov = findBox(encrypted, 'moov', 0, encrypted.length);
  if (!moov.size) throw new Error('音频文件里没有 moov（不是标准的加密 MP4）');
  const moovEnd = moov.offset + moov.size;

  const trak = findBox(encrypted, 'trak', moov.offset + moov.header, moovEnd);
  if (!trak.size) throw new Error('音频文件里没有 trak');
  const mdia = findBox(encrypted, 'mdia', trak.offset + trak.header, trak.offset + trak.size);
  if (!mdia.size) throw new Error('音轨结构不完整（缺 mdia）');
  const minf = findBox(encrypted, 'minf', mdia.offset + mdia.header, mdia.offset + mdia.size);
  if (!minf.size) throw new Error('音轨结构不完整（缺 minf）');
  const stbl = findBox(encrypted, 'stbl', minf.offset + minf.header, minf.offset + minf.size);
  if (!stbl.size) throw new Error('音轨结构不完整（缺 stbl）');
  const stblEnd = stbl.offset + stbl.size;

  const stsd = findBox(encrypted, 'stsd', stbl.offset + stbl.header, stblEnd);
  const stsz = findBox(encrypted, 'stsz', stbl.offset + stbl.header, stblEnd);
  if (!stsz.size) throw new Error('音轨结构不完整（缺 stsz）');

  let senc = findBox(encrypted, 'senc', moov.offset + moov.header, moovEnd);
  if (!senc.size) senc = findBox(encrypted, 'senc', stbl.offset + stbl.header, stblEnd);
  if (!senc.size) throw new Error('这个音源没有 IV 表（senc），没法解密');

  const mdat = findBox(encrypted, 'mdat', 0, encrypted.length);
  if (!mdat.size) throw new Error('音频文件里没有 mdat');

  const sampleSizes = parseStsz(stsz.data);
  const ivs = parseSenc(senc.data);
  if (sampleSizes.length !== ivs.length) {
    throw new Error(`音源样本数和 IV 数对不上（${sampleSizes.length}/${ivs.length}），可能不是 CENC 加密`);
  }

  const total = sampleSizes.reduce((sum, n) => sum + n, 0);
  const payload = mdat.size - mdat.header;
  if (total > payload) throw new Error('音源数据不完整，重新下载一次试试');

  const flacMetadata = stsd.size ? findFlacMetadata(stsd.data) : Buffer.alloc(0);
  const isFlac = flacMetadata.length > 0;

  const samples = new Array(sampleSizes.length);
  let offset = mdat.offset + mdat.header;
  for (let i = 0; i < sampleSizes.length; i += 1) {
    const size = sampleSizes[i];
    samples[i] = aesCtrDecrypt(key, ivs[i], encrypted.subarray(offset, offset + size));
    offset += size;
  }

  if (isFlac) {
    // dfLa 内容前 4 字节是版本，真正要的是后面的 FLAC 元信息块
    const body = flacMetadata.length > 4 ? flacMetadata.subarray(4) : flacMetadata;
    return {
      buffer: Buffer.concat([Buffer.from('fLaC', 'ascii'), body].concat(samples)),
      extension: 'flac',
      isFlac: true,
      samples: samples.length
    };
  }

  const output = Buffer.from(encrypted);
  let write = mdat.offset + mdat.header;
  for (const sample of samples) {
    sample.copy(output, write);
    write += sample.length;
  }
  if (stsd.size) replaceEnca(output, stsd.offset, stsd.offset + stsd.size);
  return { buffer: output, extension: 'm4a', isFlac: false, samples: samples.length };
}

module.exports = { decryptCenc, findBox, aesCtrDecrypt };
