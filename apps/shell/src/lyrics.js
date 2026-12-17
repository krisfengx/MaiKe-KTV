/**
 * 歌词服务
 * ========
 * 曲库的 songs.lyrics 字段大多是空的，所以歌词要单独取。
 *
 * 来源：网易云公开接口（与 karaoke-companion 的 LyricService 同源，MIT 授权）
 *   搜索: GET https://music.163.com/api/search/get/web?s=<歌名+歌手>&type=1&limit=N
 *   歌词: GET https://music.163.com/api/song/lyric?id=<id>&lv=1&kv=1&tv=-1
 *
 * 取到后按曲目 id 缓存到 <dataRoot>/lyrics/<songId>.lrc，
 * 之后同一首歌不再请求网络。
 *
 * **逐字（卡拉OK）歌词**：v1 接口的 `yrc` 字段带每个字的时间轴，格式是
 * NDJSON + YRC：
 *   {"t":0,"c":[...]}                      ← 元数据行（作词/作曲等），跳过
 *   [行起始ms,行时长ms](字起始ms,字时长ms,0)字(字起始ms,字时长ms,0)字...
 * 解析结果缓存到 <songId>.yrc.json，用来生成视频里的 ASS 卡拉OK字幕。
 *
 * ⚠️ 同曲多版本陷阱（实测踩过）：
 * 网易云上同一首歌往往有多个版本，**其中个别版本的歌词被平台做了星号替换**。
 * 例如《阴天》莫文蔚：
 *   id=108640  ->  [00:26.600]爱情究竟是精神**      ← 被替换
 *   id=277775  ->  [00:26.679]爱情究竟是精神鸦片    ← 完整
 * 早期实现只取"第一条歌手匹配"，恰好命中被替换的那个版本，于是用户无论重取
 * 多少次看到的都是星号。现在改为：按匹配度取一批候选，**优先选用没有被替换的
 * 版本**，只有全部候选都被替换时才退而用星号版（并标记 censored）。
 */

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');

/** QQ QRC 解析器版本：解析逻辑修正后 +1，让旧的错误缓存自动作废重取 */
const QRC_PARSER_VERSION = 2;

const SEARCH_API = 'https://music.163.com/api/search/get/web';
const LYRIC_API = 'https://music.163.com/api/song/lyric';
/** v1 接口才带 yrc（逐字时间轴），老接口只有逐行 */
const LYRIC_API_V1 = 'https://music.163.com/api/song/lyric/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const TIMEOUT_MS = 12000;

/** 搜索取回多少条候选（多取一些才有换版本挑干净歌词的余地） */
const SEARCH_LIMIT = 10;
/** 最多为几首候选去拉歌词，避免极端情况下打太多请求 */
const MAX_CANDIDATES = 5;

const HEADERS = { 'User-Agent': UA, 'Referer': 'https://music.163.com/' };

/** 清掉曲库歌名里常见的修饰，提高搜索命中率。 */
function cleanTitle(name) {
  return String(name || '')
    .replace(/\((HD|MV|DJ版|Live|伴奏|原版|国语|粤语|日语|英语)[^)]*\)/gi, '')
    .replace(/（[^）]*(HD|MV|DJ版|Live|伴奏|原版)[^）]*）/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .trim();
}

/** 歌手名可能是一串（"莫文蔚、李宗盛"），搜索时只取第一个。 */
function unescapeHtmlLite(s) {
  return String(s || '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");
}

function primarySinger(singer) {
  return String(singer || '').split(/[、,，/&]/)[0].trim();
}

/**
 * 歌词是否被平台做了星号替换。
 * 判据是出现连续两个及以上的 `*`——正常歌词里极少出现。
 */
function looksCensored(lrc) {
  return /\*{2,}/.test(String(lrc || ''));
}

/**
 * 解析 yrc 文本 -> [{ time, duration, words: [{ t, d, text }] }]
 *
 * yrc 是 NDJSON：元数据行是 JSON，歌词行是 YRC。两种混在一起，按首字符区分。
 * 注意字数不固定：一个 "(t,d,0)" 后面跟到下一个 "(" 之前的所有字符都属于这个字，
 * 可能包含空格（例如 "人 "）。
 */
function parseYrc(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('{')) continue;      // JSON 元数据行
    const head = s.match(/^\[(\d+),(\d+)\]/);
    if (!head) continue;
    const rest = s.slice(head[0].length);
    const words = [];
    const re = /\((\d+),(\d+),(\d+)\)([^()]*)/g;
    let m;
    while ((m = re.exec(rest)) !== null) {
      words.push({ t: Number(m[1]), d: Number(m[2]), text: m[4] });
    }
    if (words.length) {
      out.push({ time: Number(head[1]), duration: Number(head[2]), words });
    }
  }
  return out;
}

/**
 * 网易云歌词接口近期把 lrc 改成了「每行一个 JSON」的新格式：
 *   {"t":0,"c":[{"tx":"作词: "},{"tx":"李宗盛"}]}
 * 这里统一转回标准 LRC 文本，后续 parseLrc / 前端歌词条 / 缓存都只认 LRC。
 * 不是新格式（普通 LRC 文本）时原样返回。
 */
function normalizeLyricText(raw) {
  const text = String(raw || '');
  const srcLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!srcLines.length) return text;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const out = [];
  let converted = 0;
  for (const line of srcLines) {
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj.t === 'number' && Array.isArray(obj.c)) {
          converted++;
          const content = obj.c.map((x) => (x && x.tx) || '').join('').trim();
          if (content) {
            const ms = Math.max(0, Math.round(obj.t));
            const m = Math.floor(ms / 60000);
            const s = Math.floor((ms % 60000) / 1000);
            const cs = Math.floor((ms % 1000) / 10);
            out.push(`[${pad(m)}:${pad(s)}.${pad(cs)}]${content}`);
          }
          continue;
        }
      } catch { /* 不是 JSON 行，按普通 LRC 行保留 */ }
    }
    out.push(line);
  }
  // 完全没有 JSON 行说明本来就是普通 LRC，原样返回
  return converted ? out.join('\n') : text;
}

/**
 * 解析 LRC 文本 -> [{ time: 毫秒, duration, text }]
 *
 * 和渲染进程里那份的区别：这里是**给画面歌词用的**，所以时间统一成毫秒，
 * 并且顺手把 duration 补上（用下一行的开始时间），这样 ASS 滚动事件
 * 不需要再自己算行尾。
 *
 * 支持一行多个时间标签（`[00:10.00][01:20.00]副歌`），也忽略 [ar:]/[ti:] 这类元信息。
 */
function parseLrc(raw) {
  const rows = [];
  const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const line of normalizeLyricText(raw).split(/\r?\n/)) {
    const tags = [...line.matchAll(re)];
    if (!tags.length) continue;
    const text = line.replace(re, '').trim();
    if (!text) continue;
    for (const t of tags) {
      const frac = t[3] ? Number('0.' + t[3]) : 0;
      rows.push({ time: Math.round((Number(t[1]) * 60 + Number(t[2]) + frac) * 1000), text });
    }
  }
  rows.sort((a, b) => a.time - b.time);
  for (let i = 0; i < rows.length; i++) {
    const next = rows[i + 1];
    rows[i].duration = next && next.time > rows[i].time ? next.time - rows[i].time : 5000;
  }
  return rows;
}
/** 逐字数据反推逐行 LRC（时间取每行第一个字） */
function lrcFromWords(words) {
  const fmt = (ms) => {
    const t = Math.max(0, Number(ms) || 0);
    const m = String(Math.floor(t / 60000)).padStart(2, '0');
    const s = String(Math.floor((t % 60000) / 1000)).padStart(2, '0');
    const cs = String(Math.floor((t % 1000) / 10)).padStart(2, '0');
    return `[${m}:${s}.${cs}]`;
  };
  return (words || []).map((row) => `${fmt(row.time)}${(row.words || []).map((w) => w.text).join('')}`).join('\n');
}

function synthesizeWordsFromLrc(raw) {
  const rows = parseLrc(raw);
  const tokenize = (text) => String(text || '').match(/[\u4e00-\u9fff]|[a-zA-Z0-9]+|[^\s]/g) || [];
  const out = [];
  for (const row of rows) {
    const tokens = tokenize(row.text);
    if (!tokens.length) continue;
    const duration = Math.max(300, Number(row.duration) || 3000);
    const step = duration / tokens.length;
    out.push({
      time: row.time,
      duration,
      words: tokens.map((text, i) => ({
        t: Math.round(row.time + i * step),
        d: Math.max(80, Math.round(step)),
        text,
      })),
    });
  }
  return out;
}

/**
 * 标题归一化：去掉空格/标点/大小写差异，只留字。
 * "阴天(HD)" 和 "阴天" 归一化后都是 "阴天"。
 */
function normalizeTitle(s) {
  // 先走一遍 cleanTitle：曲库名带 (HD)/(Live) 这类后缀，候选那边也可能带，
  // 不先清掉的话「阴天」和「阴天 (Live)」会被判成不匹配。
  return cleanTitle(s).toLowerCase()
    .replace(/[\s\-_·、，,。.！!？?（）()\[\]【】「」"'’“”~～:：;；/\\]/g, '');
}

/** 两个字串的相似度（Dice 系数，按字符多重集算）。0~1。 */
function titleSimilarity(a, b) {
  if (!a || !b) return 0;
  const count = (s) => { const m = new Map(); for (const ch of s) m.set(ch, (m.get(ch) || 0) + 1); return m; };
  const ma = count(a), mb = count(b);
  let hit = 0;
  for (const [ch, n] of ma) hit += Math.min(n, mb.get(ch) || 0);
  return (2 * hit) / (a.length + b.length);
}

/**
 * 候选的标题是否算"匹配"。
 *
 * ⚠️ 网易云的搜索是**模糊**的：拿一个根本不存在的歌名去搜，它照样会返回一堆无关结果
 * （实测搜「这首歌肯定不存在zzzqqq123」返回了另一首歌）。
 * 不自己核对标题的话，用户会看到**别人的歌词** —— 而且歌词条本身没问题、
 * 时间轴也对得上，几乎不可能发现。所以这里必须卡一道。
 */
function titleMatches(query, candidate) {
  const a = normalizeTitle(query);
  const b = normalizeTitle(candidate);
  if (!a || !b) return false;
  if (a === b) return true;
  // 包含关系要**长度占比达标**才算：
  // 「这首歌肯定不存在zzzqqq123」里含「存在」，不卡占比就会匹配到《存在》——
  // 实测就是这个例子，用户会拿到完全无关的歌词。
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 2 && long.includes(short) && short.length / long.length >= 0.7) return true;
  return titleSimilarity(a, b) >= 0.7;
}
/**
 * QQ 音乐歌词（**兜底源**）
 * ========================
 * 网易云的库对冷门歌经常搜不到（或者搜到的是另一首歌）。QQ 音乐的曲库更大，
 * 而且它的歌词接口**只要带 Referer 就能用**，不需要登录、不需要 cookie。
 *
 * 代价：这个接口只给**逐行 LRC**，没有逐字（QRC）。所以只在网易云那条路走不通时用，
 * 界面上的"逐字上色"会自动退化成整行高亮 —— 有歌词总比没有强。
 */
const QQ_SEARCH_API = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const QQ_LYRIC_API = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg';
const QQ_QRC_API = 'https://c.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg';
const QQ_DETAIL_API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const { qrcDecrypt, unwrapQrc, parseQrc } = require('./qq-qrc');
const QQ_HEADERS = {
  Referer: 'https://y.qq.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
};
const KG_HEADERS = {
  Referer: 'https://www.kugou.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
};
const KW_HEADERS = { Referer: 'https://www.kuwo.cn/', 'User-Agent': 'okhttp/3.10.0' };
const MG_HEADERS = { Referer: 'https://music.migu.cn/', 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)' };

/** QQ 的搜索接口会包一层 `callback(...)`，剥掉再 parse。 */
function parseQQJson(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch { /* 继续 */ }
  const m = /^[^(]*\((.*)\)[;\s]*$/s.exec(s);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}
/**
 * 酷狗 KRC 逐字歌词：body 是「4 字节头 + 固定 16 字节 XOR 密钥 + zlib 压缩」。
 * 解密后每行形如：
 *   [14361,2577]<0,202,0>蜿<202,202,0>蜒<404,960,0>的...
 * 行/字时间都是毫秒，正好能转成我们统一的 words 结构。
 */
const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

function decodeKrc(base64) {
  const buf = Buffer.from(String(base64 || ''), 'base64');
  if (buf.length < 8 || buf.subarray(0, 3).toString('latin1') !== 'krc') return null;
  const body = Buffer.from(buf.subarray(4));
  for (let i = 0; i < body.length; i++) body[i] ^= KRC_KEY[i % KRC_KEY.length];
  return zlib.inflateSync(body).toString('utf8').replace(/^\uFEFF/, '');
}

function parseKrc(raw) {
  const out = [];
  const lineRe = /^\[(\d+),(\d+)\](.*)$/;
  const wordRe = /<(\d+),(\d+),\d+>([^<]*)/g;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    const words = [];
    let wm;
    wordRe.lastIndex = 0;
    while ((wm = wordRe.exec(m[3])) !== null) {
      const text = wm[3];
      if (text) words.push({ t: Number(wm[1]), d: Number(wm[2]), text });
    }
    if (words.length) out.push({ time: Number(m[1]), duration: Number(m[2]), words });
  }
  return out;
}

/** 把 KRC 的逐字行转成逐行 LRC 文本（逐行模式用，保证两种歌词都带） */
function krcWordsToLrc(rows) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return rows.map((row) => {
    const t = Math.max(0, Number(row.time) || 0);
    const text = row.words.map((w) => w.text).join('').trim();
    if (!text) return '';
    const cs = Math.floor((t % 1000) / 10);
    return `[${pad(Math.floor(t / 60000))}:${pad(Math.floor(t / 1000) % 60)}.${pad(cs)}]${text}`;
  }).filter(Boolean).join('\n');
}

class LyricsService {
  constructor({ cacheDir, searchPlatform }) {
    this.cacheDir = cacheDir;
    this.searchPlatform = typeof searchPlatform === 'function' ? searchPlatform : null;
    this._pending = new Map();   // songId -> Promise，避免同一首并发重复请求
    // 歌词文件名对齐媒体缓存：online_<平台>_<歌名 - 歌手>。<ext>
    // 这里存 songId -> 文件名主体（不含后缀），老调用方只传 id 也能找到文件。
    this.namesPath = path.join(cacheDir, 'names.json');
    this.names = new Map();
    // 纯在线模式：歌词只留在内存，不读也不写任何缓存文件
    this.memoryOnly = false;
    this.memory = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.namesPath, 'utf8'));
      for (const [id, base] of Object.entries(raw || {})) this.names.set(id, String(base));
    } catch { /* 首次运行没有索引 */ }
  }

  init() {
    try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch { /* 忽略 */ }
    this._purgeCensoredCache();
    return this;
  }

  /** 切换纯在线模式：开启后歌词只在内存里流转，不碰磁盘 */
  setMemoryOnly(on) {
    this.memoryOnly = !!on;
    this.memory.clear();
    return this;
  }

  _memKey(filePath) { return path.basename(String(filePath || '')); }

  async _writeFile(filePath, data, enc) {
    if (this.memoryOnly) {
      this.memory.set(this._memKey(filePath), String(data));
      return;
    }
    return fsp.writeFile(filePath, data, enc);
  }

  _readLocal(filePath) {
    if (this.memoryOnly) return this.memory.get(this._memKey(filePath)) ?? null;
    try { return fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  }

  _saveNames() {
    if (this.memoryOnly) return;
    try {
      const out = {};
      for (const [id, base] of this.names) out[id] = base;
      fs.writeFileSync(this.namesPath, JSON.stringify(out), 'utf8');
    } catch { /* 索引写失败不影响歌词本身 */ }
  }

  /** 文件名后缀：去掉 Windows 非法字符，但保留歌名里的括号/空格/中文 */
  static safeName(s) {
    return String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/g, '').trim();
  }

  /** 由曲目信息推导文件名主体，平台前缀照旧保留 */
  displayKey(songOrId) {
    if (songOrId && typeof songOrId === 'object') {
      const id = String(songOrId.id || '');
      const m = /^online:([^:]+):/.exec(id);
      const prefix = m ? `online_${LyricsService.safeName(m[1])}_` : '';
      const title = String(songOrId.title || songOrId.name || '').trim();
      const artist = String(songOrId.artist || songOrId.singer || '').trim();
      const tail = LyricsService.safeName(artist ? `${title} - ${artist}` : title);
      const base = tail ? prefix + tail : LyricsService.safeName(id);
      if (id && base) { this.names.set(id, base); this._saveNames(); }
      return base;
    }
    const id = String(songOrId || '');
    return this.names.get(id) || LyricsService.safeName(id);
  }

  /** 记住曲目的原名，供只传 songId 的读缓存调用使用 */
  remember(song) { if (song?.id) this.displayKey(song); }

  /**
   * 清掉早期版本缓存下来的"被星号替换"的歌词。
   *
   * 不做这一步的话，用户升级后仍然命中旧缓存，看起来像"修了没用"。
   * 删掉之后下次点歌会重新走候选优选，拿到干净版本。
   */
  _purgeCensoredCache() {
    if (this.memoryOnly) return;
    let names;
    try { names = fs.readdirSync(this.cacheDir); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.lrc')) continue;
      const full = path.join(this.cacheDir, name);
      try {
        if (looksCensored(fs.readFileSync(full, 'utf8'))) {
          fs.rmSync(full, { force: true });
          console.log('[lyrics] 已清除被屏蔽的歌词缓存:', name);
        }
      } catch { /* 读不了就跳过 */ }
    }
  }

  /** 删除某首歌的全部歌词缓存（lrc / 逐字 yrc / meta / 视频 ASS 字幕） */
  deleteCache(song) {
    let base = '';
    let id = '';
    if (song && typeof song === 'object') {
      id = String(song.id || '');
      base = this.displayKey(song);
    } else {
      id = String(song || '');
      base = id.startsWith('online:') ? this.displayKey(id) : LyricsService.safeName(id);
    }
    if (!base) return { ok: false, removed: 0 };
    let removed = 0;
    for (const suffix of ['.lrc', '.yrc.json', '.lyric-meta.json', '.karaoke.ass']) {
      try { fs.rmSync(path.join(this.cacheDir, base + suffix), { force: true }); removed += 1; } catch { /* 忽略 */ }
    }
    if (id && this.names.delete(id)) this._saveNames();
    return { ok: true, removed, base };
  }

  /** 清空平台歌词缓存；用户自己导入的歌词保留 */
  clearAllCache() {
    let removed = 0;
    const removedBases = new Set();
    let names = [];
    try { names = fs.readdirSync(this.cacheDir); } catch { return { ok: true, removed: 0 }; }
    const suffix = /\.(lrc|yrc\.json|lyric-meta\.json|karaoke\.ass)$/i;
    for (const name of names) {
      if (!suffix.test(name)) continue;
      const base = name.replace(suffix, '');
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.cacheDir, base + '.lyric-meta.json'), 'utf8'));
        if (meta && meta.source === 'user') continue;
      } catch { /* 无 meta 的旧缓存按普通缓存清理 */ }
      try { fs.rmSync(path.join(this.cacheDir, name), { force: true }); removed += 1; } catch { /* 忽略 */ }
      removedBases.add(base);
    }
    for (const [id, base] of this.names) {
      if (removedBases.has(base)) this.names.delete(id);
    }
    this._saveNames();
    return { ok: true, removed };
  }

  _cachePath(songId) { return path.join(this.cacheDir, this.displayKey(songId) + '.lrc'); }
  _wordsPath(songId) { return path.join(this.cacheDir, this.displayKey(songId) + '.yrc.json'); }
  _metaPath(songId) { return path.join(this.cacheDir, this.displayKey(songId) + '.lyric-meta.json'); }

  /** 逐字歌词缓存；没有/坏了都返回 null。 */
  readWordsCache(songId) {
    const raw = this._readLocal(this._wordsPath(songId));
    if (!raw) return null;
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) && arr.length ? arr : null;
    } catch { return null; }
  }

  readMeta(songId) {
    const raw = this._readLocal(this._metaPath(songId));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  /** 读本地缓存；没有返回 null。 */
  readCache(songId) {
    return this._readLocal(this._cachePath(songId));
  }

  async _getJson(url) {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  /**
   * 搜索网易云，返回按匹配度排序的候选 songId 列表（歌手匹配的排前面）。
   * @returns {Promise<Array<string|number>>}
   */
  async searchCandidates(name, singer) {
    const title = cleanTitle(name);
    const artist = primarySinger(singer);
    const keyword = (title + ' ' + artist).trim();
    const url = SEARCH_API + '?s=' + encodeURIComponent(keyword)
      + '&type=1&offset=0&limit=' + SEARCH_LIMIT;
    const json = await this._getJson(url);
    const songs = json?.result?.songs || [];
    if (!songs.length) return [];

    const matched = [];
    const rest = [];
    for (const s of songs) {
      // 标题不像的直接丢 —— 否则「搜不到」会变成「拿到别人的歌词」
      if (!titleMatches(title, s.name)) continue;
      const hit = !!artist && (s.artists || []).some((a) =>
        String(a.name || '').includes(artist) || artist.includes(String(a.name || '')));
      (hit ? matched : rest).push(s.id);
    }
    return [...matched, ...rest];
  }

  /**
   * 网易云这条路走不通时的兜底：去 QQ 音乐再试一次。
   * 走不通的三种情况：网易云没候选 / 候选没歌词 / 候选全是星号屏蔽版。
   */
  async _fallbackQQ(song) {
    const miss = '网易云和 QQ 音乐都没搜到匹配的歌词';
    try {
      const r = await this.fetchFromQQ(song.name, song.singer);
      if (!r) return { ok: false, error: miss };
      const words = synthesizeWordsFromLrc(r.lrc);
      await this._writeFile(this._cachePath(song.id), r.lrc, 'utf8');
      await this._writeFile(this._metaPath(song.id), JSON.stringify({ qqMid: r.qqMid, source: 'qq', wordLevel: false }), 'utf8');
      if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
      return { ok: true, lrc: r.lrc, words: words.length ? words : null, cached: false, source: 'qq', wordLevel: false };
    } catch {
      return { ok: false, error: miss };
    }
  }
  /** QQ 歌词文本里偶尔带 HTML 实体，解一下 */
  decodeQQText(s) {
    return String(s || '')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  }

  /** 按 QQ songmid 精确取歌词（当前播放的那一首，不靠搜索猜） */
  async fetchQQByMid(mid) {
    if (!mid) return null;

    // ① 官方 QRC 逐字：先把 songmid 换成数字 songid，再取加密 QRC 并本地解密。
    try {
      const detailBody = {
        comm: { ct: 24, cv: 0 },
        songInfo: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq',
          param: { song_type: 0, song_mid: mid, song_id: 0 } },
      };
      const dres = await fetch(`${QQ_DETAIL_API}?data=${encodeURIComponent(JSON.stringify(detailBody))}`,
        { headers: QQ_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const djson = await dres.json().catch(() => null);
      const songid = djson?.songInfo?.data?.track_info?.id;
      if (songid) {
        const qres = await fetch(`${QQ_QRC_API}?version=15&miniversion=82&lrctype=4&musicid=${encodeURIComponent(songid)}`,
          { headers: QQ_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const qtext = await qres.text();
        const hex = /<!\[CDATA\[\s*([0-9A-Fa-f]+)/.exec(qtext)?.[1] || '';
        const decrypted = hex ? qrcDecrypt(hex) : null;
        const words = decrypted ? parseQrc(unwrapQrc(decrypted)) : [];
        if (words.length) {
          return { lrc: lrcFromWords(words), words, wordLevel: true, qqMid: mid };
        }
      }
    } catch { /* QRC 失败退回普通 LRC */ }

    // ② 普通逐行 LRC（官方接口，没有逐字时至少保证行级精准）
    const lres = await fetch(`${QQ_LYRIC_API}?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1&g_tk=5381`,
      { headers: QQ_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!lres.ok) return null;
    const ljson = parseQQJson(await lres.text());
    const lrc = this.decodeQQText((ljson && ljson.lyric) || '');
    if (!lrc.trim()) return null;
    return { lrc, qqMid: mid, wordLevel: false };
  }

  /**
   * 取酷我某首曲目的歌词（用于「网易云歌曲回退到酷我音频」时，
   * 歌词必须跟实际播放的酷我版本对齐，不能拿网易云原曲时间轴硬套）。
   */
  async fetchFromKuwo(kuwoId) {
    if (!kuwoId) return null;
    // ⚠️ 必须带 httpsStatus=1：酷我这个接口对老 id（如晴天 228908）不加该参数会返回
    // {"data":null,"status":301,"msg":"音乐查询失败"}，明明能播放却拿不到歌词。
    const url = `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(kuwoId)}&httpsStatus=1`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)', Referer: 'https://www.kuwo.cn/' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const list = json?.data?.lrclist;
    if (!Array.isArray(list) || !list.length) return null;
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const lines = list.map((it) => {
      const t = Number(it.time) || 0;
      const text = String(it.lineLyric || '').replace(/\r/g, '').trim();
      if (!text) return '';
      const m = Math.floor(t / 60);
      const s = Math.floor(t % 60);
      const cs = Math.floor((t * 100) % 100);
      return `[${pad(m)}:${pad(s)}.${pad(cs)}]${text}`;
    }).filter(Boolean);
    return lines.length ? lines.join('\n') : null;
  }

  /** 咪咕搜索结果自带官方 lyricUrl，直接取官方 LRC（不猜歌、不跨版本） */
  async fetchFromMiguUrl(url) {
    if (!url || !/^https?:\/\//i.test(String(url))) return null;
    try {
      const res = await fetch(String(url), {
        headers: { Referer: 'https://music.migu.cn/', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      if (!text.trim().startsWith('[')) return null;
      return { lrc: text.replace(/^\uFEFF/, ''), lyricUrl: String(url), wordLevel: false };
    } catch { return null; }
  }

  /**
   * 按酷狗歌曲 hash 精确取歌词（krcs 搜索歌词候选 → lyrics 下载 base64 LRC）。
   * 酷狗曲库的歌词按文件 hash 对应，能严格对上当前播放的音频/MV 版本。
   */
  async fetchFromKugou(hash, song = {}) {
    if (!hash) return null;
    try {
      const sres = await fetch(`https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash=${encodeURIComponent(hash)}`,
        { headers: KG_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!sres.ok) return null;
      const sj = await sres.json().catch(() => null);
      const cands = Array.isArray(sj?.candidates) ? sj.candidates : [];
      if (!cands.length) return null;
      const wantMs = (Number(song.duration) || 0) * 1000;
      let pick = cands[0];
      if (wantMs > 0) {
        const scored = cands.map((c) => {
          const d = Number(c.duration) || 0;
          return { c, diff: d > 0 ? Math.abs(d - wantMs) : 999999 };
        }).sort((a, b) => a.diff - b.diff);
        if (scored[0] && scored[0].diff <= Math.max(5000, wantMs * 0.15)) pick = scored[0].c;
      }
      if (!pick?.id || !pick?.accesskey) return null;
      const download = async (fmt) => {
        const res = await fetch(`https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(pick.id)}&accesskey=${encodeURIComponent(pick.accesskey)}&fmt=${fmt}&charset=utf8`,
          { headers: KG_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) return null;
        const j = await res.json().catch(() => null);
        return j?.content || '';
      };
      // 优先拿 KRC：酷狗客户端的逐字时间轴就在里面；解不出来再退 LRC
      try {
        const krcB64 = await download('krc');
        const krc = krcB64 ? decodeKrc(krcB64) : null;
        const rows = krc ? parseKrc(krc) : [];
        if (rows.length) {
          return { lrc: krcWordsToLrc(rows), words: rows, kugouId: pick.id, wordLevel: true };
        }
      } catch { /* KRC 解不出来就走下面的 LRC */ }
      const lrcB64 = await download('lrc');
      if (!lrcB64) return null;
      const lrc = Buffer.from(lrcB64, 'base64').toString('utf8').replace(/^\uFEFF/, '');
      if (!lrc.trim()) return null;
      return { lrc, words: null, kugouId: pick.id, wordLevel: false };
    } catch { return null; }
  }

  /**
   * 从 QQ 音乐取歌词（兜底）。拿不到就返回 null，绝不抛。
   * @returns {Promise<{lrc:string, qqMid:string}|null>}
   */
  async fetchFromQQ(name, singer) {
    const title = cleanTitle(name);
    const artist = primarySinger(singer);
    const keyword = (title + ' ' + artist).trim();
    if (!keyword) return null;

    const search = async (kw) => {
      const url = QQ_SEARCH_API + '?w=' + encodeURIComponent(kw) + '&format=json&n=8&p=1&aggr=0&cr=1&new_json=1';
      const res = await fetch(url, { headers: QQ_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) return [];
      const json = parseQQJson(await res.text());
      return (json && json.data && json.data.song && json.data.song.list) || [];
    };
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_·、,，/&()（）]/g, '');
    const singerOf = (s) => (Array.isArray(s.singer) ? s.singer.map((x) => x.name || x).join(' ') : (s.singername || s.singer || ''));
    const artistOk = (s) => {
      if (!artist) return true;
      const a = norm(artist), b = norm(singerOf(s));
      return !!b && (b.includes(a) || a.includes(b));
    };
    const pickFrom = (list) => {
      const titled = list.filter((s) => titleMatches(title, s.title || s.songname || s.name));
      if (!titled.length) return null;
      // 标题必须匹配；歌手能对上的优先，避免同名的翻唱/Live 版本串歌词
      return titled.find(artistOk) || titled[0];
    };

    let list = await search(keyword);
    let pick = pickFrom(list);
    // B站 UP 主名当歌手搜不到时，退回只按歌名找并做标题匹配
    if (!pick && artist) {
      list = await search(title);
      pick = pickFrom(list);
    }
    if (!pick) return null;
    const mid = pick.songmid || pick.mid;
    if (!mid) return null;

    const lres = await fetch(`${QQ_LYRIC_API}?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1&g_tk=5381`,
      { headers: QQ_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!lres.ok) return null;
    const ljson = parseQQJson(await lres.text());
    const lrc = this.decodeQQText((ljson && ljson.lyric) || '');
    if (!lrc.trim()) return null;
    return { lrc, qqMid: mid };
  }
  /** 只取最匹配的一个候选（保留给需要单一结果的调用方）。 */
  async searchSongId(name, singer) {
    const list = await this.searchCandidates(name, singer);
    return list.length ? list[0] : null;
  }

  /** 拉取 LRC 文本（老接口，只有逐行）。 */
  async fetchLrc(neteaseId) {
    const url = LYRIC_API + '?id=' + neteaseId + '&lv=1&kv=1&tv=-1';
    const json = await this._getJson(url);
    return normalizeLyricText(json?.lrc?.lyric || '');
  }

  /**
   * 一次请求同时拿逐行 + 逐字。
   * 只有 v1 接口返回 yrc；拿不到 yrc 时 yrc 为空字符串，不影响逐行歌词。
   */
  async fetchBundle(neteaseId) {
    const url = LYRIC_API_V1 + '?id=' + neteaseId
      + '&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1&ytv=-1&yrv=-1';
    const json = await this._getJson(url);
    return {
      lrc: normalizeLyricText(json?.lrc?.lyric || ''),
      yrc: json?.yrc?.lyric || '',
      // 有逐行没逐字时，klyric 是逐行版的"逐字"，质量差一些，暂时不用
    };
  }

  /** B站标题里抠出「歌名 + 歌手」：《愿与愁》百万豪装… → 愿与愁 */
  _lyricQuery(song) {
    let name = String(song?.title || song?.name || '');
    const bracket = name.match(/《([^》]+)》/);
    if (bracket) name = bracket[1];
    name = cleanTitle(name)
      .replace(/^\s*【[^】]*】\s*/g, '')
      .replace(/^\s*[\u4e00-\u9fa5A-Za-z0-9]{2,8}\s*[《【(]/, '')
      .split(/\s+[-–—|]\s+/)[0]
      .replace(/[（(](?:TV|Live|现场|片段|MV|HD)[^）)]*[）)]/gi, '')
      .replace(/(?:4K|8K|1080P|720P|超清|高清|修复版?|重制版?|完整版?)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    let singer = primarySinger(song?.artist || song?.singer || '');
    // 上传者名字可能混进 artist，歌名里带歌手名时把它提出来
    if (!singer && song?.singer && name.includes(song.singer)) singer = primarySinger(song.singer);
    return { name, singer };
  }

  /** 酷我移动端搜歌，取严格匹配的 musicId */
  async searchKuwoId(name, singer) {
    const kw = `${name} ${singer}`.trim();
    if (!kw) return null;
    const qs = new URLSearchParams({
      client: 'kt', all: kw, pn: '0', rn: '10', uid: '0',
      ver: 'kwplayer_ar_9.2.2.1', vipver: '1', newver: '1', ft: 'music',
      cluster: '0', strategy: '2012', encoding: 'utf8', rformat: 'json',
      mobi: '1', issubtitle: '1',
    });
    const res = await fetch(`http://search.kuwo.cn/r.s?${qs}`, { headers: KW_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = JSON.parse(text.slice(text.indexOf('{'))); }
    const list = Array.isArray(json?.abslist) ? json.abslist : [];
    const clean = cleanTitle(name);
    const hit = list.find((it) => titleMatches(clean, unescapeHtmlLite(it.SONGNAME)))
      || list[0];
    if (!hit) return null;
    return String(hit.MUSICRID || '').replace(/^MUSIC_/, '') || null;
  }

  /** 酷狗移动端搜歌，取 hash（fetchFromKugou 直接认这个值） */
  async searchKugouHash(name, singer, durationSec) {
    const kw = `${name} ${singer}`.trim();
    if (!kw) return null;
    const u = new URL('http://mobilecdn.kugou.com/api/v3/search/song');
    u.searchParams.set('keyword', kw);
    u.searchParams.set('page', '1');
    u.searchParams.set('pagesize', '12');
    const res = await fetch(u, { headers: KG_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const json = await res.json().catch(() => null);
    const list = Array.isArray(json?.data?.info) ? json.data.info : [];
    const clean = cleanTitle(name);
    const matched = list.filter((it) => titleMatches(clean, String(it.songname || '')));
    const pool = matched.length ? matched : list;
    if (!pool.length) return null;
    const want = Number(durationSec || 0) * 1000;
    const pick = want > 0
      ? [...pool].sort((a, b) => Math.abs(Number(a.duration || 0) - want) - Math.abs(Number(b.duration || 0) - want))[0]
      : pool[0];
    return String(pick.hash || '') || null;
  }

  /** 咪咕歌词（接口可能改版，失败就当这源没有） */
  async fetchFromMigu(id) {
    if (!id) return null;
    const res = await fetch(`https://music.migu.cn/v3/api/music/audioPlayer/getLyric?copyrightId=${encodeURIComponent(id)}`,
      { headers: MG_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = (await res.text()).trim();
    if (!text.startsWith('{')) return null;
    const json = JSON.parse(text);
    const lrc = String(json?.lyric || json?.data?.lyric || '');
    return lrc.trim() ? lrc : null;
  }

  /**
   * B站视频没有平台歌词：按 QQ > 网易云 > 酷我 > 酷狗 > 咪咕 找匹配歌词。
   * 每一步都严格核对标题，宁可不显示也不拿别的歌的时间轴硬套。
   */
  async findLyricsAcrossPlatforms(song) {
    const { name, singer } = this._lyricQuery(song);
    if (!name) return null;
    const steps = [
      ['qq', async () => {
        const r = await this.fetchFromQQ(name, singer);
        if (!r) return null;
        // 拿到 songmid 后优先取 QQ 官方 QRC 逐字，逐行 LRC 由同一份逐字轴生成
        let full = null;
        try { full = await this.fetchQQByMid(r.qqMid); } catch { /* 退回普通 LRC */ }
        if (full && full.lrc && full.lrc.trim()) {
          return {
            lrc: full.lrc, words: full.words || null, wordLevel: full.wordLevel === true,
            source: 'qq', lyricId: r.qqMid,
          };
        }
        return { lrc: r.lrc, words: null, wordLevel: false, source: 'qq', lyricId: r.qqMid };
      }],
      ['netease', async () => {
        const ids = await this.searchCandidates(name, singer);
        for (const id of ids.slice(0, 3)) {
          const b = await this.fetchBundle(id);
          if (!b.lrc.trim() || looksCensored(b.lrc)) continue;
          const words = parseYrc(b.yrc);
          return { lrc: b.lrc, words: words.length ? words : null, wordLevel: words.length > 0, source: 'netease', lyricId: String(id) };
        }
        return null;
      }],
      ['kuwo', async () => {
        const id = await this.searchKuwoId(name, singer);
        const lrc = id ? await this.fetchFromKuwo(id) : null;
        return lrc ? { lrc, words: null, wordLevel: false, source: 'kuwo', lyricId: id } : null;
      }],
      ['kugou', async () => {
        const hash = await this.searchKugouHash(name, singer, song.duration);
        const kg = hash ? await this.fetchFromKugou(hash, song) : null;
        return kg ? { lrc: kg.lrc, words: kg.words || null, wordLevel: kg.wordLevel === true, source: 'kugou', lyricId: hash } : null;
      }],
      ['migu', async () => {
        let id = '';
        if (this.searchPlatform) {
          const r = await this.searchPlatform('migu', `${name} ${singer}`.trim(), { page: 1, pageSize: 8 });
          const clean = cleanTitle(name);
          const pick = (r?.songs || []).find((x) => titleMatches(clean, x.title || ''));
          id = pick?.id || '';
        }
        const lrc = id ? await this.fetchFromMigu(id) : null;
        return lrc ? { lrc, words: null, wordLevel: false, source: 'migu', lyricId: id } : null;
      }],
    ];
    for (const [, fn] of steps) {
      try { const found = await fn(); if (found?.lrc?.trim()) return found; }
      catch { /* 换下一个平台 */ }
    }
    return null;
  }

  /**
   * 取歌词（先查缓存）。
   *
   * 候选里优先返回**没有被星号替换**的版本；全都带星号时退而用第一份，
   * 并在结果里带 censored: true，让界面有机会提示用户。
   *
   * 同时会尽量带回**逐字时间轴**（words），拿不到就是 null —— 逐行歌词照常用。
   *
   * @param {{id:string, name:string, singer:string}} song
   * @returns {Promise<{ok:boolean, lrc?:string, words?:Array|null, cached?:boolean, censored?:boolean, error?:string}>}
   */
  /** 只有逐字时间轴时，也要有一份逐行 LRC：从 words 反推，保证两种模式都能用 */
  async ensureBoth(songId, r) {
    if (!r || !r.ok || !songId) return r;
    let lrc = String(r.lrc || '');
    if (!lrc.trim() && Array.isArray(r.words) && r.words.length) lrc = lrcFromWords(r.words);
    let words = Array.isArray(r.words) && r.words.length ? r.words : synthesizeWordsFromLrc(lrc);
    if (lrc.trim()) {
      try { await this._writeFile(this._cachePath(songId), normalizeLyricText(lrc), 'utf8'); } catch { /* 忽略 */ }
    }
    if (words.length) {
      try { await this._writeFile(this._wordsPath(songId), JSON.stringify(words), 'utf8'); } catch { /* 忽略 */ }
    }
    return { ...r, lrc: lrc.trim() ? normalizeLyricText(lrc) : lrc, words: words.length ? words : null };
  }

  /** 缓存是否和「取歌词的平台+id」对不上 */
  _isStaleFor(meta, platform, id, song) {
    if (!meta || !meta.source) return true;
    const sid = String(id || '');
    if (platform === 'kuwo') {
      // 官方酷我歌词按 id 校验；官方取不到时可能落到其他平台的严格匹配歌词，
      // 这种缓存用 searchTitle 校验，避免下次播放被误判成陈旧缓存删掉。
      if (meta.source === 'kuwo') return String(meta.kuwoId || '') !== sid;
      return String(meta.searchTitle || '') !== this._lyricQuery(song || {}).name;
    }
    if (platform === 'netease' && sid) return meta.source !== 'netease' || String(meta.neteaseId || '') !== sid;
    if (platform === 'qq' && sid) return meta.source !== 'qq' || String(meta.qqMid || '') !== sid;
    if (platform === 'kugou' && sid) return meta.source !== 'kugou' || String(meta.kugouHash || '') !== sid;
    if (platform === 'migu') {
      const url = String(song?.lyricUrl || '');
      return meta.source !== 'migu' || (!!url && String(meta.miguUrl || '') !== url);
    }
    if (platform === 'bilibili') {
      const q = this._lyricQuery(song || {});
      return !meta.source || meta.source === 'bilibili' || String(meta.searchTitle || '') !== q.name;
    }
    return false;
  }

  /** 音源回退到别的平台时，原始平台是第二歌词源（例如网易云回退酷我音频） */
  _secondaryLyric(song) {
    const origPlatform = String(song?.platform || '');
    const origId = String(song?.platformId || '').replace(/^online:[^:]+:/, '');
    if (!origPlatform || !origId) return null;
    const primaryPlatform = String(song?.lyricPlatform || song?.platform || '');
    const primaryId = String(song?.lyricId || origId).replace(/^online:[^:]+:/, '');
    return origPlatform === primaryPlatform && origId === primaryId ? null : { platform: origPlatform, id: origId };
  }

  async _trySecondary(song) {
    const sec = this._secondaryLyric(song);
    if (!sec) return null;
    try {
      if (sec.platform === 'netease') return await this.fetchBundle(sec.id);
      if (sec.platform === 'qq') return await this.fetchQQByMid(sec.id);
      if (sec.platform === 'kugou') return await this.fetchFromKugou(sec.id, song);
      if (sec.platform === 'migu') return await this.fetchFromMiguUrl(song.lyricUrl);
      if (sec.platform === 'kuwo') {
        const lrc = await this.fetchFromKuwo(sec.id);
        return lrc ? { lrc, yrc: '', source: 'kuwo' } : null;
      }
    } catch { /* 第二歌词源失败就当没有 */ }
    return null;
  }

  async _saveSecondary(song, found) {
    if (!found || !String(found.lrc || '').trim()) return null;
    const sec = this._secondaryLyric(song);
    if (!sec) return null;
    const lrc = normalizeLyricText(found.lrc);
    const yrcWords = (Array.isArray(found.words) && found.words.length) ? found.words : parseYrc(found.yrc || '');
    const words = yrcWords.length ? yrcWords : synthesizeWordsFromLrc(lrc);
    const meta = sec.platform === 'netease' ? { neteaseId: sec.id, source: 'netease', wordLevel: yrcWords.length > 0 }
      : sec.platform === 'qq' ? { qqMid: sec.id, source: 'qq', wordLevel: found.wordLevel === true,
        ...(found.wordLevel === true ? { qrcParser: QRC_PARSER_VERSION } : {}) }
        : sec.platform === 'kugou' ? { kugouHash: sec.id, source: 'kugou', wordLevel: yrcWords.length > 0 }
          : sec.platform === 'migu' ? { miguUrl: song.lyricUrl || '', source: 'migu', wordLevel: false }
            : { kuwoId: sec.id, source: 'kuwo', wordLevel: false };
    await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
    await this._writeFile(this._metaPath(song.id), JSON.stringify(meta), 'utf8');
    if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
    return { ok: true, lrc, words: words.length ? words : null, cached: false,
      source: sec.platform, wordLevel: yrcWords.length > 0, fallbackToOriginalPlatform: true };
  }

  /**
   * 导入用户自己的歌词文件：
   *  - .lrc/.txt：逐行 LRC（若内容本身是 YRC 格式会自动按逐字解析）
   *  - .yrc：官方逐字文本格式 [start,dur](start,dur,0)字...
   *  - .json：本应用缓存的逐字数组，或 { lrc, words } 对象
   * 导入后 source='user'，永久优先于平台缓存；有逐字数据时 wordLevel=true，任何模式都优先逐字。
   */
  async importFromFile(songId, filePath, song = null) {
    if (!songId) return { ok: false, error: '缺少曲目信息' };
    if (song) this.remember(song);
    let raw = '';
    try { raw = fs.readFileSync(String(filePath), 'utf8').replace(/^\uFEFF/, ''); }
    catch (e) { return { ok: false, error: '读取歌词文件失败：' + e.message }; }
    if (!raw.trim()) return { ok: false, error: '歌词文件是空的' };

    const ext = String(filePath).toLowerCase().split('.').pop();
    let lrc = '';
    let words = null;
    let wordLevel = false;

    const parseWordArray = (arr) => {
      if (!Array.isArray(arr) || !arr.length) return null;
      const rows = arr.filter((r) => r && typeof r === 'object' && Array.isArray(r.words));
      if (!rows.length) return null;
      return rows.map((r) => ({
        time: Number(r.time) || 0,
        duration: Number(r.duration) || 0,
        words: r.words.filter((w) => w && w.text).map((w) => ({
          text: String(w.text), t: Number(w.t) || 0, d: Math.max(10, Number(w.d) || 10),
        })),
      })).filter((r) => r.words.length);
    };

    const trimmed = raw.trim();
    if (ext === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const j = JSON.parse(trimmed);
        if (Array.isArray(j)) {
          words = parseWordArray(j);
        } else if (j && typeof j === 'object') {
          words = parseWordArray(j.words || j.wordLines || j.yrcWords);
          if (typeof j.lrc === 'string') lrc = normalizeLyricText(j.lrc);
          else if (typeof j.lyric === 'string') lrc = normalizeLyricText(j.lyric);
          else if (typeof j.text === 'string') lrc = normalizeLyricText(j.text);
        }
      } catch { /* 按文本格式继续尝试 */ }
    }
    if (!words || !words.length) {
      // YRC 逐字格式（含 .yrc 或扩展名写错的情况）
      if (ext === 'yrc' || /^\s*\[\d+,\d+\]\(/.test(trimmed) || /\[\d+,\d+\]\([\s\S]*?\)/.test(trimmed)) {
        const parsed = parseYrc(trimmed);
        if (parsed.length) words = parsed;
      }
    }
    if (words && words.length) {
      wordLevel = true;
      if (!lrc.trim()) lrc = lrcFromWords(words);
    } else if (!lrc.trim()) {
      lrc = normalizeLyricText(raw);
    }
    if (!lrc.trim() && (!words || !words.length)) return { ok: false, error: '没有解析出有效歌词' };
    if (!words || !words.length) words = synthesizeWordsFromLrc(lrc);

    await this._writeFile(this._cachePath(songId), normalizeLyricText(lrc), 'utf8');
    if (words.length) await this._writeFile(this._wordsPath(songId), JSON.stringify(words), 'utf8');
    await this._writeFile(this._metaPath(songId), JSON.stringify({
      source: 'user', imported: true, wordLevel, importedAt: Date.now(),
      importedFile: String(filePath).split(/[\\/]/).pop() || '',
    }), 'utf8');
    return { ok: true, lrc: normalizeLyricText(lrc), words: words.length ? words : null, wordLevel, source: 'user' };
  }

  async get(song) {
    const r = await this._getInternal(song);
    return this.ensureBoth(song?.id, r);
  }

  async _getInternal(song) {
    if (!song || !song.id) return { ok: false, error: '缺少曲目信息' };
    this.remember(song);

    const lyricPlatform = String(song.lyricPlatform || song.platform || '');
    const lyricIdRaw = song.lyricId || song.platformId || '';
    const lyricId = String(lyricIdRaw).replace(/^online:[^:]+:/, '');
    const kuwoId = lyricPlatform === 'kuwo' ? String(song.kuwoId || lyricId || '') : '';

    // 缓存校验：缓存对应的平台/歌曲 id 必须与当前播放的实际音源一致，
    // 否则是旧版本/旧候选的歌词（会不同步），直接丢弃重取。
    let cached = this.readCache(song.id);
    if (cached) {
      const meta = this.readMeta(song.id) || {};
      // 用户导入的歌词永远优先，不做平台来源校验、不自动覆盖
      if (meta.source === 'user') {
        const norm = normalizeLyricText(cached);
        const words = this.readWordsCache(song.id) || synthesizeWordsFromLrc(norm);
        return {
          ok: true, lrc: norm, words: words.length ? words : null, cached: true,
          source: 'user', wordLevel: meta.wordLevel === true, imported: true,
        };
      }
      const primaryStale = this._isStaleFor(meta, lyricPlatform, lyricId || kuwoId, song);
      const sec = this._secondaryLyric(song);
      const secondaryStale = !sec || this._isStaleFor(meta, sec.platform, sec.id, song);
      // 音源回退到别的平台时，原平台歌词是合法的第二来源，不能一上来就删掉
      // B站旧缓存可能只存了逐行：来源平台本来有官方逐字（QQ QRC / 网易云 YRC / 酷狗 KRC）时重取升级
      const biliUpgrade = lyricPlatform === 'bilibili' && meta.wordLevel !== true
        && ['qq', 'netease', 'kugou'].includes(String(meta.source || ''));
      // QQ QRC 旧解析器会把多字词截成单字（韩文/英文歌尤其明显），升级后自动重取
      const qqQrcStale = meta.source === 'qq' && meta.wordLevel === true
        && Number(meta.qrcParser || 0) < QRC_PARSER_VERSION;
      const stale = (primaryStale && secondaryStale) || biliUpgrade || qqQrcStale;
      if (stale) {
        for (const fp of [this._cachePath(song.id), this._wordsPath(song.id), this._metaPath(song.id)]) {
          try { await fsp.rm(fp, { force: true }); } catch { /* 忽略 */ }
        }
        cached = null;
      }
    }
    if (cached) {
      // 旧缓存里可能是网易云的新 JSON 格式：读出来时顺手归一化并回写
      const norm = normalizeLyricText(cached);
      if (norm !== cached) {
        cached = norm;
        try { await this._writeFile(this._cachePath(song.id), norm, 'utf8'); } catch { /* 忽略 */ }
      }
      const meta = this.readMeta(song.id) || {};
      const words = this.readWordsCache(song.id);
      // 老缓存只有逐行。有 neteaseId 就后台补一次逐字，补到了再通知上层刷新字幕，
      // 不阻塞这次返回（否则每次点老歌都要多等一个网络往返）。
      if (meta.source === 'kugou' && lyricId && meta.wordLevel !== true) {
        // 老酷狗缓存是合成字轴：后台换成真正的 KRC 逐字数据
        this._backfillKugou(song.id, lyricId, song);
      } else if (!words) {
        this._backfillWords(song.id, meta?.neteaseId || null, song);
      }
      return {
        ok: true, lrc: cached, words: words || null, cached: true,
        source: meta.source || (meta.qqMid ? 'qq' : 'netease'),
        wordLevel: !!meta.wordLevel,
      };
    }

    if (this._pending.has(song.id)) return this._pending.get(song.id);

    // B站视频本身没有歌词：缓存没命中时按已登录账号可用的平台依次找严格匹配的歌词
    if (lyricPlatform === 'bilibili') {
      const found = await this.findLyricsAcrossPlatforms(song);
      if (!found) return { ok: false, reason: 'NO_LYRICS', error: 'B站视频未在各音乐平台找到匹配歌词' };
      const lrc = normalizeLyricText(found.lrc);
      const words = found.wordLevel && Array.isArray(found.words) && found.words.length
        ? found.words : synthesizeWordsFromLrc(lrc);
      const q = this._lyricQuery(song);
      await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
      await this._writeFile(this._metaPath(song.id), JSON.stringify({
        source: found.source, lyricId: found.lyricId, searchTitle: q.name, wordLevel: found.wordLevel,
      }), 'utf8');
      if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
      return { ok: true, lrc, words: words.length ? words : null, wordLevel: found.wordLevel,
        cached: false, source: found.source, lyricId: found.lyricId };
    }

    const task = (async () => {
      try {
        // ① 酷我音频：优先用该曲目自己的歌词，保证与实际播放的版本对齐
        if (lyricPlatform === 'kuwo') {
          let kwLrc = await this.fetchFromKuwo(kuwoId).catch(() => null);
          let kwId = kuwoId;
          // 有些老曲目的 platformId 不是歌词接口认的 id，按歌名/歌手再搜一次酷我 id
          if (!kwLrc) {
            const altId = await this.searchKuwoId(song.name || song.title, song.singer || song.artist).catch(() => null);
            if (altId && altId !== kuwoId) {
              kwLrc = await this.fetchFromKuwo(altId).catch(() => null);
              if (kwLrc) kwId = altId;
            }
          }
          // 酷我官方歌词确实没有时，再按严格歌名/歌手去其他平台找一份；只要能播就尽量给歌词
          if (!kwLrc) {
            const found = await this.findLyricsAcrossPlatforms(song).catch(() => null);
            if (found && String(found.lrc || '').trim()) {
              const lrc = normalizeLyricText(found.lrc);
              const foundWords = Array.isArray(found.words) && found.words.length
                ? found.words : (parseYrc(found.yrc || ''));
              const words = foundWords.length ? foundWords : synthesizeWordsFromLrc(lrc);
              const q = this._lyricQuery(song);
              await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
              await this._writeFile(this._metaPath(song.id), JSON.stringify({
                source: found.source, lyricId: found.lyricId || '', searchTitle: q.name,
                wordLevel: foundWords.length > 0,
              }), 'utf8');
              if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
              return { ok: true, lrc, words: words.length ? words : null, cached: false,
                source: found.source, wordLevel: foundWords.length > 0 };
            }
            return { ok: false, reason: 'NO_LYRICS', error: '未找到与当前酷我音频匹配的歌词' };
          }
          const words = synthesizeWordsFromLrc(kwLrc);
          await this._writeFile(this._cachePath(song.id), kwLrc, 'utf8');
          await this._writeFile(this._metaPath(song.id), JSON.stringify({ source: 'kuwo', kuwoId: kwId, wordLevel: false }), 'utf8');
          if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
          return { ok: true, lrc: kwLrc, words: words.length ? words : null, cached: false, source: 'kuwo', wordLevel: false };
        }

        // ①.5 酷狗：按歌曲 hash 精确取酷狗自己的歌词（严格对应实际播放的音频/MV）
        if (lyricPlatform === 'kugou') {
          const kg = await this.fetchFromKugou(lyricId, song).catch(() => null);
          if (!kg) return { ok: false, reason: 'NO_LYRICS', error: '酷狗未找到这首歌的歌词' };
          const lrc = normalizeLyricText(kg.lrc);
          const wordLevel = kg.wordLevel === true;
          const words = wordLevel && Array.isArray(kg.words) && kg.words.length
            ? kg.words : synthesizeWordsFromLrc(lrc);
          await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
          await this._writeFile(this._metaPath(song.id), JSON.stringify({ source: 'kugou', kugouHash: lyricId, wordLevel }), 'utf8');
          if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
          return { ok: true, lrc, words: words.length ? words : null, cached: false, source: 'kugou', wordLevel };
        }

        // ①.6 咪咕：搜索结果自带官方 lyricUrl，直接按该 URL 取官方歌词
        if (lyricPlatform === 'migu') {
          const mg = song.lyricUrl ? await this.fetchFromMiguUrl(song.lyricUrl).catch(() => null) : null;
          if (mg && mg.lrc.trim()) {
            const lrc = normalizeLyricText(mg.lrc);
            const words = synthesizeWordsFromLrc(lrc);
            await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
            await this._writeFile(this._metaPath(song.id), JSON.stringify({ source: 'migu', miguUrl: mg.lyricUrl, wordLevel: false }), 'utf8');
            if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
            return { ok: true, lrc, words: words.length ? words : null, cached: false, source: 'migu', wordLevel: false };
          }
        }

        // ② QQ 音乐：优先用当前播放歌曲的 songmid 精确取歌词（不能靠搜索首条，容易串版本）
        if (lyricPlatform === 'qq') {
          let qq = lyricId ? await this.fetchQQByMid(lyricId).catch(() => null) : null;
          if (!qq) qq = await this.fetchFromQQ(song.name, song.singer).catch(() => null);
          if (qq && qq.lrc.trim()) {
            const lrc = normalizeLyricText(qq.lrc);
            const realWords = Array.isArray(qq.words) && qq.words.length ? qq.words : null;
            const words = realWords || synthesizeWordsFromLrc(lrc);
            const wordLevel = realWords ? true : false;
            await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
            const metaOut = { qqMid: qq.qqMid, source: 'qq', wordLevel };
            if (wordLevel) metaOut.qrcParser = QRC_PARSER_VERSION;
            await this._writeFile(this._metaPath(song.id), JSON.stringify(metaOut), 'utf8');
            if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
            return { ok: true, lrc, words: words.length ? words : null, cached: false, source: 'qq', wordLevel, qqMid: qq.qqMid };
          }
          return { ok: false, reason: 'NO_LYRICS', error: 'QQ音乐未找到这首歌的歌词' };
        }

        // ③ 网易云：优先用当前歌曲 id 精确取歌词（带逐字 yrc），严格对应实际播放的歌曲/MV
        if (lyricPlatform === 'netease' && lyricId) {
          const exact = await this.fetchBundle(lyricId).catch(() => null);
          if (exact && exact.lrc.trim()) {
            const lrc = normalizeLyricText(exact.lrc);
            const yrcWords = parseYrc(exact.yrc);
            const wordLevel = yrcWords.length > 0;
            const words = wordLevel ? yrcWords : synthesizeWordsFromLrc(lrc);
            await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
            await this._writeFile(this._metaPath(song.id), JSON.stringify({ neteaseId: lyricId, source: 'netease', wordLevel }), 'utf8');
            if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
            return {
              ok: true, lrc, words: words.length ? words : null, cached: false,
              source: 'netease', wordLevel, neteaseId: lyricId, censored: looksCensored(lrc),
            };
          }
        }

        // ④ 曲库/其他来源：网易云搜索严格匹配候选（保持原有防串歌逻辑）
        const candidates = await this.searchCandidates(song.name, song.singer);
        if (!candidates.length) return await this._fallbackQQ(song);

        // 先取最匹配的那条。正常情况只发一次请求。
        const first = await this.fetchBundle(candidates[0]);
        if (!first.lrc.trim()) return await this._fallbackQQ(song);

        let chosen = first;
        let chosenId = candidates[0];
        let censored = looksCensored(first.lrc);

        // 只有第一候选被星号替换时才往后找干净版本，
        // 这样"没搜到"的语义不会被放宽（否则乱搜也能命中别的歌）。
        if (censored) {
          for (const id of candidates.slice(1, MAX_CANDIDATES)) {
            let bundle;
            try { bundle = await this.fetchBundle(id); } catch { continue; }
            if (!bundle.lrc.trim() || looksCensored(bundle.lrc)) continue;
            chosen = bundle; chosenId = id; censored = false;
            break;
          }
        }

        // 网易云这边全是星号屏蔽版时，去 QQ 碰碰运气（那边经常有干净版）
        if (censored) {
          const qq = await this.fetchFromQQ(song.name, song.singer).catch(() => null);
          if (qq && !looksCensored(qq.lrc)) {
            const lrc = normalizeLyricText(qq.lrc);
            const words = synthesizeWordsFromLrc(lrc);
            await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
            await this._writeFile(this._metaPath(song.id), JSON.stringify({ qqMid: qq.qqMid, source: 'qq', wordLevel: false }), 'utf8');
            if (words.length) await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
            return { ok: true, lrc, words: words.length ? words : null, cached: false, source: 'qq', wordLevel: false, qqMid: qq.qqMid };
          }
        }

        const lrc = normalizeLyricText(chosen.lrc);
        const yrcWords = parseYrc(chosen.yrc);
        const wordLevel = yrcWords.length > 0;
        const words = wordLevel ? yrcWords : synthesizeWordsFromLrc(lrc);
        await this._writeFile(this._cachePath(song.id), lrc, 'utf8');
        await this._writeFile(this._metaPath(song.id), JSON.stringify({ neteaseId: chosenId, source: 'netease', wordLevel }), 'utf8');
        if (words.length) {
          await this._writeFile(this._wordsPath(song.id), JSON.stringify(words), 'utf8');
        }
        return {
          ok: true, lrc, words: words.length ? words : null,
          cached: false, source: 'netease', wordLevel, neteaseId: chosenId, censored,
        };
      } catch (e) {
        return { ok: false, error: e.message };
      } finally {
        this._pending.delete(song.id);
      }
    })();

    this._pending.set(song.id, task);
    const result = await task;
    // 回退音源的平台没歌词时，退回原始平台（例如网易云音频回退酷我后，
    // 酷我这首没歌词，就用原来网易云那首的逐字歌词）。
    if (result.ok && result.wordLevel === true) return result;
    // 原始平台可能给真逐字（yrc），回退平台往往只有逐行——逐字优先。
    if ((!result.ok && result.reason === 'NO_LYRICS') || result.ok) {
      const secondary = await this._trySecondary(song);
      const saved = secondary ? await this._saveSecondary(song, secondary) : null;
      if (saved && (!result.ok || saved.wordLevel === true)) return saved;
    }
    return result;
  }

  /**
   * 后台补逐字歌词（老缓存升级用）。补到就缓存并通知上层。
   * neteaseId 缺失时自己搜一次（早期缓存没记 id）。
   */
  _backfillWords(songId, neteaseId, song) {
    this.remember(song);
    const key = 'w:' + songId;
    if (this._pending.has(key)) return this._pending.get(key);
    const task = (async () => {
      try {
        let id = neteaseId;
        if (!id) {
          if (!song) return null;
          const cands = await this.searchCandidates(song.name, song.singer);
          if (!cands.length) return null;
          id = cands[0];
        }
        const bundle = await this.fetchBundle(id);
        let words = parseYrc(bundle.yrc);
        const realWordLevel = words.length > 0;
        if (!words.length) words = synthesizeWordsFromLrc(this.readCache(songId) || bundle.lrc);
        if (!words.length) return null;
        const oldMeta = this.readMeta(songId) || {};
        await this._writeFile(this._metaPath(songId), JSON.stringify({
          ...oldMeta, neteaseId: id, source: oldMeta.source || 'netease',
          // 只有真拿到 yrc 才算逐字；合成的字轴不能在 auto 模式下冒充逐字歌词
          wordLevel: realWordLevel || oldMeta.wordLevel === true,
        }), 'utf8');
        await this._writeFile(this._wordsPath(songId), JSON.stringify(words), 'utf8');
        try { this.onWordsReady?.(songId, words); } catch { /* 回调失败不影响缓存 */ }
        return words;
      } catch { return null; } finally { this._pending.delete(key); }
    })();
    this._pending.set(key, task);
    return task;
  }

  /** 老酷狗缓存升级：把 LRC 合成字轴换成 KRC 真逐字数据 */
  _backfillKugou(songId, hash, song) {
    this.remember(song);
    const key = 'kg:' + songId;
    if (this._pending.has(key)) return this._pending.get(key);
    const task = (async () => {
      try {
        const kg = await this.fetchFromKugou(hash, song);
        if (!kg?.wordLevel || !kg.words?.length) return null;
        const lrc = normalizeLyricText(kg.lrc);
        const oldMeta = this.readMeta(songId) || {};
        await this._writeFile(this._cachePath(songId), lrc, 'utf8');
        await this._writeFile(this._metaPath(songId), JSON.stringify({ ...oldMeta, wordLevel: true }), 'utf8');
        await this._writeFile(this._wordsPath(songId), JSON.stringify(kg.words), 'utf8');
        try { this.onWordsReady?.(songId, kg.words); } catch { /* 回调失败不影响缓存 */ }
        return kg.words;
      } catch { return null; } finally { this._pending.delete(key); }
    })();
    this._pending.set(key, task);
    return task;
  }
}

module.exports = { LyricsService, cleanTitle, primarySinger, looksCensored, normalizeLyricText, parseYrc, parseLrc, synthesizeWordsFromLrc,
  normalizeTitle, titleSimilarity, titleMatches };