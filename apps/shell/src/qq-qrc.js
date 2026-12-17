'use strict';

/**
 * QQ音乐 QRC 逐字歌词解密。
 * 参考 LDDC / Lyricify 的公开实现，移植为纯 JS（无第三方依赖）。
 * QQ 用的是改造过的 3DES（自定义 S 盒），Node 内置 des-ede3 解不出来。
 */
const zlib = require('zlib');

const SBOX = [[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,15,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,10,13,8,9,4,5,11,12,7,2,14],[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]];
const DECRYPT = 0;

const bitnum = (a, b, c) => ((a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)] >> (7 - (b % 8))) & 1) << c;
const bitnum_intr = (a, b, c) => (((a >>> (31 - b)) & 1) << c);
const bitnum_intl = (a, b, c) => (((a << b) & 0x80000000) >>> c);
const sbox_bit = (a) => ((a & 0x20) | ((a & 0x1f) >> 1) | ((a & 0x01) << 4));

const IP0 = [57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const IP1 = [56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6];
const FP_ORDER = [3, 2, 1, 0, 7, 6, 5, 4];
const FP_BASE = [7, 6, 5, 4, 3, 2, 1, 0];

function initialPermutation(state, input) {
  for (let i = 0; i < 32; i++) {
    state[0] |= bitnum(input, IP0[i], 31 - i);
    state[1] |= bitnum(input, IP1[i], 31 - i);
  }
}

function inversePermutation(state, output) {
  for (let b = 0; b < 8; b++) {
    const outByte = FP_ORDER[b];
    const base = FP_BASE[b];
    let val = 0;
    for (let m = 0; m < 4; m++) {
      val |= bitnum_intr(state[1], base + 8 * m, 7 - 2 * m);
      val |= bitnum_intr(state[0], base + 8 * m, 6 - 2 * m);
    }
    output[outByte] = val;
  }
}

function F(state, key) {
  const t1 = (bitnum_intl(state, 31, 0) | ((state & 0xf0000000) >>> 1) | bitnum_intl(state, 4, 5) |
    bitnum_intl(state, 3, 6) | ((state & 0x0f000000) >>> 3) | bitnum_intl(state, 8, 11) |
    bitnum_intl(state, 7, 12) | ((state & 0x00f00000) >>> 5) | bitnum_intl(state, 12, 17) |
    bitnum_intl(state, 11, 18) | ((state & 0x000f0000) >>> 7) | bitnum_intl(state, 16, 23));
  const t2 = (bitnum_intl(state, 15, 0) | ((state & 0x0000f000) << 15) | bitnum_intl(state, 20, 5) |
    bitnum_intl(state, 19, 6) | ((state & 0x00000f00) << 13) | bitnum_intl(state, 24, 11) |
    bitnum_intl(state, 23, 12) | ((state & 0x000000f0) << 11) | bitnum_intl(state, 28, 17) |
    bitnum_intl(state, 27, 18) | ((state & 0x0000000f) << 9) | bitnum_intl(state, 0, 23));
  let l = [
    (t1 >>> 24) & 0xff, (t1 >>> 16) & 0xff, (t1 >>> 8) & 0xff,
    (t2 >>> 24) & 0xff, (t2 >>> 16) & 0xff, (t2 >>> 8) & 0xff,
  ];
  l = l.map((x, i) => x ^ key[i]);
  let s = ((SBOX[0][sbox_bit(l[0] >> 2)] << 28) |
    (SBOX[1][sbox_bit(((l[0] & 0x03) << 4) | (l[1] >> 4))] << 24) |
    (SBOX[2][sbox_bit(((l[1] & 0x0f) << 2) | (l[2] >> 6))] << 20) |
    (SBOX[3][sbox_bit(l[2] & 0x3f)] << 16) |
    (SBOX[4][sbox_bit(l[3] >> 2)] << 12) |
    (SBOX[5][sbox_bit(((l[3] & 0x03) << 4) | (l[4] >> 4))] << 8) |
    (SBOX[6][sbox_bit(((l[4] & 0x0f) << 2) | (l[5] >> 6))] << 4) |
    SBOX[7][sbox_bit(l[5] & 0x3f)]) >>> 0;
  return (bitnum_intl(s, 15, 0) | bitnum_intl(s, 6, 1) | bitnum_intl(s, 19, 2) |
    bitnum_intl(s, 20, 3) | bitnum_intl(s, 28, 4) | bitnum_intl(s, 11, 5) |
    bitnum_intl(s, 27, 6) | bitnum_intl(s, 16, 7) | bitnum_intl(s, 0, 8) |
    bitnum_intl(s, 14, 9) | bitnum_intl(s, 22, 10) | bitnum_intl(s, 25, 11) |
    bitnum_intl(s, 4, 12) | bitnum_intl(s, 17, 13) | bitnum_intl(s, 30, 14) |
    bitnum_intl(s, 9, 15) | bitnum_intl(s, 1, 16) | bitnum_intl(s, 7, 17) |
    bitnum_intl(s, 23, 18) | bitnum_intl(s, 13, 19) | bitnum_intl(s, 31, 20) |
    bitnum_intl(s, 26, 21) | bitnum_intl(s, 2, 22) | bitnum_intl(s, 8, 23) |
    bitnum_intl(s, 18, 24) | bitnum_intl(s, 12, 25) | bitnum_intl(s, 29, 26) |
    bitnum_intl(s, 5, 27) | bitnum_intl(s, 21, 28) | bitnum_intl(s, 10, 29) |
    bitnum_intl(s, 3, 30) | bitnum_intl(s, 24, 31));
}

function crypt(input, output, key) {
  const state = [0, 0];
  initialPermutation(state, input);
  for (let i = 0; i < 15; i++) {
    const temp = state[1];
    state[1] = F(state[1], key[i]) ^ state[0];
    state[0] = temp;
  }
  state[0] = F(state[1], key[15]) ^ state[0];
  inversePermutation(state, output);
}

function keySchedule(key, schedule, mode) {
  const shifts = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
  const permC = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1,
    58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
  const permD = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5,
    60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
  const compress = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3,
    25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39,
    50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31];
  let c = 0, d = 0;
  for (let i = 0; i < 28; i++) {
    c |= bitnum(key, permC[i], 31 - i);
    d |= bitnum(key, permD[i], 31 - i);
  }
  for (let i = 0; i < 16; i++) {
    const sh = shifts[i];
    c = ((c << sh) | (c >>> (28 - sh))) & 0xfffffff0;
    d = ((d << sh) | (d >>> (28 - sh))) & 0xfffffff0;
    const to = mode === DECRYPT ? 15 - i : i;
    schedule[to] = [0, 0, 0, 0, 0, 0];
    for (let j = 0; j < 24; j++) schedule[to][j >> 3] |= bitnum_intr(c, compress[j], 7 - (j % 8));
    for (let j = 24; j < 48; j++) schedule[to][j >> 3] |= bitnum_intr(d, compress[j] - 27, 7 - (j % 8));
  }
}

function qrcDecrypt(hex) {
  if (!hex || !hex.trim()) return null;
  const encrypted = Buffer.from(hex.replace(/\s+/g, ''), 'hex');
  const key = Buffer.from('!@#)(*$%123ZXC!@!@#)(NHL');
  const schedule = [[], [], []];
  keySchedule(key, schedule[2], DECRYPT);
  keySchedule(key.subarray(8), schedule[1], 1);
  keySchedule(key.subarray(16), schedule[0], DECRYPT);
  const out = Buffer.alloc(encrypted.length);
  for (let i = 0; i < encrypted.length; i += 8) {
    const block = Buffer.alloc(8);
    encrypted.copy(block, 0, i, i + 8);
    const a = Buffer.alloc(8), b = Buffer.alloc(8);
    crypt(block, a, schedule[0]);
    crypt(a, b, schedule[1]);
    crypt(b, a, schedule[2]);
    a.copy(out, i);
  }
  try { return zlib.inflateSync(out).toString('utf8'); } catch { return null; }
}

/** 从 lyric_download.fcg 的伪 XML 里提取 LyricContent 文本 */
function unwrapQrc(text) {
  const match = /LyricContent=(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(text || '');
  let raw = match ? (match[1] || match[2]) : '';
  if (!raw) {
    const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(text || '');
    raw = cdata ? cdata[1] : '';
  }
  return raw.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

/** QRC 文本 -> 逐字行数据 */
function parseQrc(raw) {
  const rows = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const head = /^\[(\d+),(\d+)\](.*)$/.exec(line.trim());
    if (!head) continue;
    const time = Number(head[1]) || 0;
    const duration = Number(head[2]) || 0;
    const body = head[3] || '';
    const words = [];
    // QRC 的正文是「文本(开始,时长)文本(开始,时长)…」，一个文本可能是多个字：
    // 中文 QRC 常按单字切，但韩文/英文经常按词或音节切（如 "얼굴이 (20062,533)"）。
    // 旧实现用 `(.?)\(` 只取时间标签前最后一个字符，导致韩文只剩每句的末字。
    // 这里按时间标签位置切出完整的文本段，保留原文里的空格。
    const tagRe = /\((\d+),(\d+)\)/g;
    let last = 0;
    let m;
    while ((m = tagRe.exec(body)) !== null) {
      const text = body.slice(last, m.index);
      last = tagRe.lastIndex;
      if (!text) continue;
      words.push({
        text,
        t: Number(m[1]) || 0,
        d: Math.max(10, Number(m[2]) || 10),
      });
    }
    if (!words.length) continue;
    rows.push({ time, duration, words });
  }
  return rows;
}

module.exports = { qrcDecrypt, unwrapQrc, parseQrc };
