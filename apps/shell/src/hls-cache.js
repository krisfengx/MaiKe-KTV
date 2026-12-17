'use strict';

/**
 * HLS（m3u8）分片下载与合并
 * ========================
 * QQ MV 等在线视频是 HLS 分段流，不是单个 mp4 文件。
 * 这里把清单里的分片按顺序下载，支持：
 *   - master playlist 自动选最高码率子清单
 *   - TS 分片直接拼接成 .ts；fMP4（#EXT-X-MAP + m4s）拼成 .mp4
 *   - AES-128 加密分片（URI / IV / 默认按序号生成 IV）
 *   - EXT-X-BYTERANGE 分片
 *
 * 下载写入调用方给的临时 .part 路径，成功由调用方原子改名并写元数据。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseHlsKeyLine(line) {
  const method = (/METHOD=([A-Z0-9-]+)/i.exec(line)?.[1] || 'NONE').toUpperCase();
  const uri = /URI="([^"]+)"/i.exec(line)?.[1] || '';
  const ivHex = /IV=0x([0-9a-f]+)/i.exec(line)?.[1] || '';
  return { method, uri, ivHex };
}

/** 拉取 HLS 清单；如果是 master playlist，选最高码率的子清单 */
async function fetchHlsPlaylist(url, headers = {}) {
  const get = async (u) => {
    const res = await fetch(u, { headers, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('HLS 清单获取失败 HTTP ' + res.status);
    return res.text();
  };
  const text = await get(url);
  if (!/#EXT-X-STREAM-INF/i.test(text)) return { url, text };
  const lines = text.split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number(/BANDWIDTH=(\d+)/i.exec(line)?.[1] || 0);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
    const next = lines[j]?.trim();
    if (!next) continue;
    const abs = new URL(next, url).href;
    if (!best || bw > best.bw) best = { bw, url: abs };
  }
  if (!best) return { url, text };
  return { url: best.url, text: await get(best.url) };
}

/** 解析媒体 HLS 清单里的分片、加密 key、fMP4 初始化段 */
function parseHlsMediaPlaylist(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let mediaSequence = 0;
  let key = null;
  let mapUrl = '';
  let byteRange = null;
  let rangeOffset = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const k = parseHlsKeyLine(line);
      key = k.method === 'NONE' ? null : { ...k, uri: k.uri ? new URL(k.uri, baseUrl).href : '' };
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const uri = /URI="([^"]+)"/i.exec(line)?.[1];
      if (uri) mapUrl = new URL(uri, baseUrl).href;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const m = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/i.exec(line);
      if (m) byteRange = { length: Number(m[1]), offset: m[2] !== undefined ? Number(m[2]) : null };
      continue;
    }
    if (line.startsWith('#')) continue;
    const seq = mediaSequence + segments.length;
    const segUrl = new URL(line, baseUrl).href;
    let range = null;
    if (byteRange) {
      range = { length: byteRange.length, offset: byteRange.offset === null ? rangeOffset : byteRange.offset };
      rangeOffset = range.offset + range.length;
    } else {
      rangeOffset = 0;
    }
    segments.push({ url: segUrl, seq, key: key ? { ...key } : null, byteRange: range });
    byteRange = null;
  }
  return { segments, mapUrl };
}

function hlsIsFmp4(playlistText, segments, mapUrl) {
  if (mapUrl || /#EXT-X-MAP/i.test(playlistText || '')) return true;
  return (segments || []).some((s) => /\.(m4s|mp4)(?:$|\?)/i.test(s.url));
}

async function fetchHlsBuffer(url, headers = {}, byteRange = null) {
  const h = { ...headers };
  if (byteRange) h.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
  const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('HLS 分片下载失败 HTTP ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

function decryptHlsSegment(buf, keyInfo, keyBuf, seq) {
  if (!keyInfo || keyInfo.method === 'NONE') return buf;
  if (keyInfo.method !== 'AES-128') throw new Error('不支持的 HLS 加密方式: ' + keyInfo.method);
  let iv;
  if (keyInfo.ivHex) {
    iv = Buffer.from(keyInfo.ivHex.padStart(32, '0').slice(-32), 'hex');
  } else {
    iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(seq), 8);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
  return Buffer.concat([decipher.update(buf), decipher.final()]);
}

/**
 * 下载并拼接所有分片到 partPath。
 * @param {{playlistUrl:string, playlistText:string, headers?:object, partPath:string, onProgress?:(p:{received:number,percent:number,index:number,count:number})=>void}} opts
 * @returns {Promise<{bytes:number, segments:number, fmp4:boolean}>}
 */
async function downloadHlsSegments({ playlistUrl, playlistText, headers = {}, partPath, onProgress }) {
  const { segments, mapUrl } = parseHlsMediaPlaylist(playlistText, playlistUrl);
  if (!segments.length) throw new Error('HLS 清单里没有分片');
  const fmp4 = hlsIsFmp4(playlistText, segments, mapUrl);
  fs.mkdirSync(path.dirname(partPath), { recursive: true });
  let fd = null;
  let received = 0;
  const keyCache = new Map();
  try {
    fd = fs.openSync(partPath, 'w');
    const writeBuf = (buf) => {
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
      received += buf.length;
    };
    if (mapUrl) writeBuf(await fetchHlsBuffer(mapUrl, headers, null));
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      let buf = await fetchHlsBuffer(seg.url, headers, seg.byteRange);
      if (seg.key && seg.key.method === 'AES-128') {
        if (!seg.key.uri) throw new Error('HLS 加密分片缺少 key 地址');
        if (!keyCache.has(seg.key.uri)) {
          keyCache.set(seg.key.uri, await fetchHlsBuffer(seg.key.uri, headers, null));
        }
        buf = decryptHlsSegment(buf, seg.key, keyCache.get(seg.key.uri), seg.seq);
      } else if (seg.key) {
        decryptHlsSegment(buf, seg.key, Buffer.alloc(16), seg.seq); // 触发不支持的加密方式错误
      }
      writeBuf(buf);
      if (typeof onProgress === 'function') {
        onProgress({
          received,
          percent: Math.min(99, Math.round((i + 1) / segments.length * 100)),
          index: i,
          count: segments.length,
        });
      }
    }
    try { fs.fsyncSync(fd); } catch { /* 忽略 */ }
    fs.closeSync(fd);
    fd = null;
    return { bytes: received, segments: segments.length, fmp4 };
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
    try { fs.rmSync(partPath, { force: true }); } catch { /* 忽略 */ }
    throw e;
  }
}

module.exports = {
  parseHlsKeyLine,
  fetchHlsPlaylist,
  parseHlsMediaPlaylist,
  hlsIsFmp4,
  fetchHlsBuffer,
  decryptHlsSegment,
  downloadHlsSegments,
};
