/**
 * 在线搜歌 / 搜 MV
 * =================
 * 本地曲库（muse.db）只有 KTV 片源；曲库里搜不到的歌，走这里在线找。
 *
 * 主源：**网易云公开接口**（无需登录、无需凭证）
 *   搜歌     GET /api/cloudsearch/pc?s=<kw>&type=1&limit=N&offset=M
 *            —— 用 cloudsearch 而不是老的 search/get/web：**它直接返回完整封面 URL**
 *               （al.picUrl），老接口只给一个需要自己算加密串的 picId。
 *   搜 MV    GET /api/cloudsearch/pc?s=<kw>&type=1004
 *            —— 返回真正的 MV 条目（mvs），带 cover 封面、时长、歌手，
 *               而且 id 就是 mvId，可以直接拿去取播放地址。
 *   MV 直链  GET /api/mv/detail?id=<mvId>
 *            —— data.brs 是「按清晰度分的可直接播放的 mp4 直链」
 *               （实测 240/480/720/1080 四档，video/mp4，支持 Range）
 *
 * 备源：**酷我**（同样免登录）
 *   搜歌     http://search.kuwo.cn/r.s
 *   音频直链 https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=MUSIC_<id>&format=mp3
 *            —— 用 App 端在用的 convert_url3（返回 JSON），不再用老的 convert_url/response=url。
 *            —— 酷我的 MV 接口需要浏览器生成的 token，取不到，所以只用它补音频。
 *
 * 注意：这类公开接口随时可能变；失败时给可读错误，不要静默返回空。
 */
'use strict';

const { shareTitle } = require('./platforms/common');

const NETEASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Referer': 'https://music.163.com',
};
const KUWO_UA = 'okhttp/3.10.0';
const TIMEOUT_MS = 12000;

/** 清掉歌名里的修饰，提高搜索命中率。 */
function cleanKeyword(kw) {
  return String(kw || '')
    .replace(/\((HD|MV|DJ版|Live|伴奏|原版|国语|粤语|日语|英语)[^)]*\)/gi, '')
    .replace(/（[^）]*(HD|MV|DJ版|Live|伴奏|原版)[^）]*）/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .trim();
}

/** 标题归一化：去掉括号补充说明，用于跨平台兜底匹配（如「연애의 조건 (LOVE OPTIONS) (恋爱的条件)」） */
function baseSongTitle(s) {
  return String(s || '')
    .replace(/[（(【\[].*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
function sameSongTitle(a, b) {
  const x = baseSongTitle(a);
  const y = baseSongTitle(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

function unescapeHtml(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&[a-z]+;/gi, '')
    .trim();
}

function neteaseHeaders(ctx = {}) {
  return ctx?.cookie ? { ...NETEASE_HEADERS, Cookie: ctx.cookie } : NETEASE_HEADERS;
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * 网易云搜歌。
 * @param {string} keyword
 * @param {{page?:number, pageSize?:number, onlyMv?:boolean}} [opts]
 */
/** 封面 URL 统一升到 https（接口给的是 http，混合内容容易被拦） */
function httpsUrl(u) {
  const s = String(u || '').trim();
  return s.startsWith('http://') ? 'https://' + s.slice(7) : s;
}

/**
 * 搜歌（网易云）。
 *
 * 用 cloudsearch 而不是老的 search/get/web：**它直接返回完整封面 URL**（al.picUrl）。
 * 老接口只给 picId，要自己算那个加密路径段才能拼出图片地址。
 */
async function searchNetease(keyword, opts = {}, ctx = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return { ok: false, error: '请输入搜索词' };
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const url = 'https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent(kw)
      + `&type=1&limit=${pageSize}&offset=${(page - 1) * pageSize}`;
    const json = await getJson(url, neteaseHeaders(ctx));
    const raw = json?.result?.songs || [];
    const songs = raw.map((s) => ({
      platform: 'netease',
      id: String(s.id),
      title: s.name || '',
      artist: (s.ar || []).map((a) => a.name).join('/'),
      duration: Math.round((s.dt || 0) / 1000),
      hasMv: Number(s.mv) > 0,
      mvId: Number(s.mv) > 0 ? String(s.mv) : null,
      album: s.al?.name || '',
      cover: httpsUrl(s.al?.picUrl),
    }));
    return { ok: true, songs, hasMore: raw.length >= pageSize };
  } catch (e) {
    return { ok: false, error: `网易云搜索失败: ${e.message}` };
  }
}

/**
 * 搜 MV（网易云）。
 *
 * 用 cloudsearch 的 type=1004：返回的是**真正的 MV 条目**，
 * 带封面（cover）、时长、歌手，而且 id 就是 mvId。
 *
 * 早先的做法是"搜歌再筛 mvid>0"，那样拿到的是歌曲条目、没有 MV 封面，
 * 而且 MV 数量比真实 MV 少（很多 MV 没有对应的单曲条目）。
 */
async function searchNeteaseMv(keyword, opts = {}, ctx = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return { ok: false, error: '请输入搜索词' };
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const url = 'https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent(kw)
      + `&type=1004&limit=${pageSize}&offset=${(page - 1) * pageSize}`;
    const json = await getJson(url, neteaseHeaders(ctx));
    const raw = json?.result?.mvs || [];
    const songs = raw.map((m) => ({
      platform: 'netease',
      id: String(m.id),
      mvId: String(m.id),
      title: m.name || '',
      artist: m.artistName || (m.artists || []).map((a) => a.name).join('/'),
      duration: Math.round((m.duration || 0) / 1000),
      hasMv: true,
      album: '',
      cover: httpsUrl(m.cover),
    }));
    return { ok: true, songs, hasMore: raw.length >= pageSize };
  } catch (e) {
    return { ok: false, error: `网易云搜 MV 失败: ${e.message}` };
  }
}

/**
 * 取 MV 直链（网易云）。返回各清晰度，挑一个默认。
 * @param {string|number} mvId
 * @param {{quality?:string}} [opts] 240/480/720/1080，默认取可用的最高
 */
async function resolveMvUrl(mvId, opts = {}, ctx = {}) {
  if (!mvId) return { ok: false, error: '缺少 MV id' };
  try {
    const json = await getJson(`https://music.163.com/api/mv/detail?id=${encodeURIComponent(mvId)}`, neteaseHeaders(ctx));
    if (json.code !== 200 || !json.data) return { ok: false, error: json.message || 'MV 不存在' };
    const brs = json.data.brs || {};
    const qualities = Object.keys(brs).filter((k) => brs[k]);
    if (!qualities.length) return { ok: false, error: '这个 MV 没有可用清晰度' };
    const want = opts.quality && brs[opts.quality] ? opts.quality
      : qualities.sort((a, b) => Number(b) - Number(a))[0];
    return {
      ok: true,
      url: brs[want],
      quality: want,
      available: qualities.sort((a, b) => Number(b) - Number(a)),
      name: json.data.name || '',
      duration: Math.round((json.data.duration || 0) / 1000),
    };
  } catch (e) {
    return { ok: false, error: `取 MV 地址失败: ${e.message}` };
  }
}

/**
 * 取网易云音频直链（需要已登录 Cookie）。
 *
 * 网易云的「歌曲播放地址」接口对未登录请求返回 code -110 / url=null；
 * 带上登录后的 MUSIC_U Cookie 就能拿到完整 MP3（原唱，不是酷我上的翻唱）。
 * 仅用于没有 MV 的网易云歌曲，有 MV 的仍优先播 MV。
 */
async function resolveNeteaseAudioUrl(songId, opts = {}, ctx = {}) {
  if (!songId) return { ok: false, error: '缺少歌曲 id' };
  if (!ctx?.cookie) return { ok: false, reason: 'AUTH_REQUIRED', error: '请先登录网易云账号以播放原唱音频' };
  const id = String(songId).replace(/^online:netease:/, '');
  const level = opts.level || (ctx?.preferHighBitrate ? 'exhigh' : 'standard');
  const requestLevel = async (lv) => {
    const url = `https://music.163.com/api/song/enhance/player/url/v1?ids=%5B${encodeURIComponent(id)}%5D&level=${encodeURIComponent(lv)}&encodeType=mp3`;
    try {
      const json = await getJson(url, neteaseHeaders(ctx));
      const d = (json?.data || [])[0] || {};
      if (json?.code === 200 && d.url) {
        return {
          ok: true, url: d.url,
          quality: d.br ? Math.round(d.br / 1000) : null,
          audioQuality: d.br ? `${Math.round(d.br / 1000)}kbps ${String(d.type || 'mp3').toUpperCase()}` : '标准音质',
          size: d.size || 0, type: d.type || 'mp3',
          platform: 'netease', source: 'netease-audio', level: lv,
        };
      }
      return {
        ok: false, reason: 'NO_PLAYABLE_RESOURCE', code: d.code ?? json?.code,
        error: '网易云没有返回可播放的原唱音频（可能需要 VIP 或版权限制）',
      };
    } catch (e) {
      return { ok: false, error: '取网易云音频地址失败: ' + e.message };
    }
  };
  const high = await requestLevel(level);
  if (ctx?.preferHighBitrate) {
    if (!high.ok) return high; // 开了高码率就不再降级到 standard
    if (!isHighBitrateAudio(high)) {
      return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '网易云未返回 320kbps 以上音源' };
    }
    return high;
  }
  // 未开高码率时：高码率没有不等于不能播，再按标准音质取一次
  if (!high.ok && level !== 'standard') return requestLevel('standard');
  return high;
}

/**
 * 酷我搜歌（备源）。只用于补歌，不提供 MV。
 */
async function searchKuwo(keyword, opts = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return { ok: false, error: '请输入搜索词' };
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  // 用酷我移动端搜索参数（client=kt + ver/vipver/mobi...）：
  // 老 PC 接口 itemset=web_2013 会把有版权的原唱过滤掉/压到很后面，
  // 只能搜到翻唱、DJ、Live 等；移动端参数才能搜到原唱（如《主角》- 马里奥）。
  const qs = new URLSearchParams({
    client: 'kt', all: kw, pn: String(page - 1), rn: String(pageSize),
    uid: '0', ver: 'kwplayer_ar_9.2.2.1', vipver: '1', newver: '1',
    ft: 'music', cluster: '0', strategy: '2012', encoding: 'utf8',
    rformat: 'json', mobi: '1', issubtitle: '1', show_copyright_off: '1',
  });
  try {
    const res = await fetch(`http://search.kuwo.cn/r.s?${qs}`, {
      headers: { 'User-Agent': KUWO_UA, 'Accept': '*/*' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, error: `酷我搜索 HTTP ${res.status}` };
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = JSON.parse(text.slice(text.indexOf('{'))); }
    const list = Array.isArray(json.abslist) ? json.abslist : [];
    const songs = list.map((it) => {
      let rid = String(it.MUSICRID || '');
      if (rid.startsWith('MUSIC_')) rid = rid.slice(6);
      const hasMv = String(it.MVFLAG || '') === '1';
      const fee = it.payInfo?.feeType || {};
      const requiresVip = String(fee.song || '') === '1'
        && (String(it.payInfo?.paytype || '') === '3' || String(it.tpay || '') === '1');
      let cover = it.web_albumpic_short || it.albumpic || '';
      if (cover && !/^https?:/i.test(cover)) cover = 'https://img1.kuwo.cn/star/albumcover/' + cover;
      return {
        platform: 'kuwo', id: rid,
        title: unescapeHtml(it.SONGNAME), artist: unescapeHtml(it.ARTIST || '未知'),
        duration: Number(it.DURATION) || 0, hasMv, mvId: hasMv ? rid : null,
        requiresVip,
        album: unescapeHtml(it.ALBUM || it.album || ''), cover: httpsUrl(cover),
      };
    }).filter((s) => s.id);

    // 搜索词可能是「马里奥 主角」「主角 马里奥」甚至「马里奥的主角」：
    // 按歌名/歌手同时打分，严格匹配排最前，VIP/版权曲不额外过滤。
    const tokens = kw.replace(/的/g, ' ').split(/[\s()[\]【】（）|+、,，&]+/).map((x) => x.toLowerCase())
      .filter((x) => x && !/^(的|会员|vip|歌曲|官方|mv|video)$/i.test(x));
    const score = (s) => {
      const title = cleanKeyword(s.title).toLowerCase();
      const artist = String(s.artist || '').toLowerCase();
      let n = 0;
      for (const tok of tokens) {
        if (title === tok) n += 6;
        else if (title.includes(tok)) n += 3;
        if (artist.includes(tok)) n += 3;
      }
      // 歌曲模式不做任何剔除/降权：会员曲、伴奏、翻唱都照样返回，只按匹配度排序。
      return n;
    };
    songs.sort((a, b) => score(b) - score(a));

    // 两种模式严格划界：MV 模式只留 MV，歌曲模式不过滤任何曲目。
    if (opts.onlyMv) {
      const mvSongs = songs.filter((s) => s.hasMv);
      return { ok: true, songs: mvSongs, hasMore: list.length >= pageSize };
    }
    return { ok: true, songs, hasMore: list.length >= pageSize };
  } catch (e) {
    return { ok: false, error: `酷我搜索失败: ${e.message}` };
  }
}

/**
 * 取酷我的可播放音频直链（备源用）。
 */
/** 酷我最近对部分/全部歌曲返回 11 秒占位音频（内容就是「当前仅在手机端播放」） */
function isKuwoPlaceholder(url) {
  return /\/588957081\.mp3(?:\?|$)/i.test(String(url || ''));
}

/** B站兜底候选里要剔除明显的无人声版本，否则会出现“只有伴奏没有人唱” */
const VOCALLESS_RE = /(伴奏|纯音乐|和声|无人声|inst(?:rumental)?|karaoke|cover|翻唱|串烧|鼓谱|音高测量|清唱|demo|试听)/i;
// B站标题常用 𝐇𝐢-𝐑𝐞𝐬 这类数学粗体字符，NFKC 归一化后才能命中 Hi-res 规则
function hasVocals(title) { return !VOCALLESS_RE.test(String(title || '').normalize('NFKC')); }

/** 从音质描述里解析 kbps；无损/杜比直接视为高于 320k。 */
function parseAudioBitrate(result) {
  const s = [result?.audioQuality, result?.quality, result?.bitrate]
    .filter(Boolean).map((x) => String(x)).join(' ');
  if (/flac|hires|hi-res|无损|lossless|杜比|dolby|atmos|母带/i.test(s)) return Infinity;
  const m = s.match(/(\d+(?:\.\d+)?)\s*k(?:bps)?/i);
  return m ? Number(m[1]) : null;
}

/** 「优先高码率」开启时，只有明确 >=320kbps（或无损）才算合格。 */
function isHighBitrateAudio(result, min = 320) {
  const br = parseAudioBitrate(result);
  return br != null && br >= Number(min || 320);
}

/** B站候选排序：先尽量靠近搜索条目，再优先高品质音频版本（关键词统一 +100） */
function biliCandidateScore(title, duration, expected) {
  const t = String(title || '').normalize('NFKC');
  let score = 0;
  if (/hi[- ]?res|hires|无损|lossless|flac|高解析|母带|master|hifi|高保真|录音棚|studio|杜比|dolby|atmos|全景声|发烧|大声听|百万豪装/i.test(t)) score += 100;
  if (/4k|1080p|蓝光|\bbd\b/i.test(t)) score += 10;
  if (/live|现场|演唱会|巡演|concert|dj|remix|加速|降调|变速/i.test(t)) score -= 80;
  const diff = Math.abs((Number(duration) || 0) - (Number(expected) || 0));
  return score - Math.min(diff, 60) * 2;
}

/**
 * 兜底音源的总时长必须和搜索条目基本一致。
 * 差太多通常是 live/剪辑/串烧版本，歌词按原曲时间轴就会整体错位。
 */
/** 不再自动推算歌词偏移：时长差只提示，逐歌偏移完全由用户手动调 */
function suggestedLyricOffsetMs() { return 0; }

function durationClose(actual, expected) {
  const a = Number(actual) || 0;
  const e = Number(expected) || 0;
  if (!a || !e) return true; // 没时长信息时不拦，避免误杀
  return Math.abs(a - e) <= Math.max(5, e * 0.03);
}

/** 酷我返回占位提示时，按同曲名+歌手回退到酷狗可播版本（歌词仍按酷我原曲加载） */
async function resolveKuwoPlaceholderFallback(rid, opts = {}, ctx = {}) {
  if (ctx?.disableFallback) return null;
  const title = String(opts.title || '').trim();
  if (!title) return null;
  try {
    const kugou = require('./platforms/kugou');
    const kw = `${title} ${opts.artist || ''}`.trim();
    const found = await kugou.search(kw, { page: 1, pageSize: 10 }, { cookie: ctx.kugouCookie || '' });
    const hit = (found.songs || []).find((s) => {
      const t = String(s.title || '').replace(/\s*[（(].*$/, '').trim();
      const okTitle = t === title || t.includes(title) || title.includes(t);
      const okArtist = !opts.artist || String(s.artist || '').includes(String(opts.artist).slice(0, 2));
      return okTitle && okArtist;
    });
    if (!hit) return null;
    const alt = await kugou.resolveAudio(hit.id, { duration: opts.duration || hit.duration }, { cookie: ctx.kugouCookie || '' });
    if (alt.ok) {
      return {
        ...alt, fallbackPlatform: 'kugou', source: 'kuwo-kugou',
        lyricPlatform: 'kuwo', lyricId: String(rid),
        warning: '酷我当前只返回手机端提示，已自动用同曲的可播版本播放；歌词仍按酷我原曲加载。',
      };
    }
    // 酷狗未登录/无权限时再试网易云
    const ns = await searchNetease(kw, { page: 1, pageSize: 5 }, { cookie: ctx.neteaseCookie || '' });
    const nhit = (ns.songs || []).find((s) => {
      const okTitle = sameSongTitle(s.title, title);
      const okArtist = !opts.artist || String(s.artist || '').includes(String(opts.artist).slice(0, 2));
      return okTitle && okArtist;
    });
    let nr = null;
    if (nhit) {
      nr = await resolveNeteaseAudioUrl(nhit.id, { duration: opts.duration || nhit.duration }, { cookie: ctx.neteaseCookie || '' });
      if (nr.ok) {
        return {
          ...nr, fallbackPlatform: 'netease', source: 'kuwo-netease',
          lyricPlatform: 'kuwo', lyricId: String(rid),
          warning: '酷我当前只返回手机端提示，已自动用同曲的可播版本播放；歌词仍按酷我原曲加载。',
        };
      }
    }
    // 最后回退 B站（免登录）：按歌名+时长找同曲 MV/音频
    const bili = require('./platforms/bilibili');
    const bs = await bili.search(kw, { page: 1, pageSize: 10 }, {});
    // 标题命中且时长接近的候选都试一遍：第一个实际时长对不上就换下一个
    const artistNorm = String(opts.artist || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    const candidates = (bs.songs || [])
      .filter((s) => {
        const t = String(s.title || '').normalize('NFKC');
        const tl = t.toLowerCase().replace(/\s+/g, '');
        // B站 uploader 不是歌手，必须从标题里确认歌手对齐，避免拿翻唱/同名其他歌手顶替
        const artistHit = !artistNorm || tl.includes(artistNorm) || tl.includes(artistNorm.slice(0, 2));
        return (t.includes(title) || title.includes(t)) && artistHit && hasVocals(t) && durationClose(s.duration, opts.duration);
      })
      .sort((x, y) => biliCandidateScore(y.title, y.duration, opts.duration) - biliCandidateScore(x.title, x.duration, opts.duration)
        || Math.abs((Number(x.duration) || 0) - Number(opts.duration || 0)) - Math.abs((Number(y.duration) || 0) - Number(opts.duration || 0)));
    for (const bhit of candidates) {
      const br = await bili.resolveAudio(bhit.id,
        { quality: ctx.biliQuality || ctx.quality, hires: ctx.biliHires !== false },
        { cookie: ctx.biliCookie || '', biliQuality: ctx.biliQuality, biliHires: ctx.biliHires });
      // resolveCid 拿到的是实际分 P 时长；搜索标题相同但 live/剪辑版会差几十秒，必须挡掉
      if (br.ok && durationClose(br.duration || bhit.duration, opts.duration)) {
        return {
          ...br, fallbackPlatform: 'bilibili', source: 'kuwo-bilibili',
          fallbackTitle: String(bhit.title || ''),
          lyricPlatform: 'kuwo', lyricId: String(rid),
          warning: '酷我当前只返回手机端提示，已自动用 B站同曲播放；歌词仍按酷我原曲加载。',
        };
      }
    }
    return null;
  } catch { return null; }
}

async function resolveKuwoAudioUrl(rid, opts = {}, ctx = {}) {
  if (!rid) return { ok: false, error: '缺少曲目 id' };
  try {
    const id = String(rid).startsWith('MUSIC_') ? String(rid) : `MUSIC_${rid}`;
    // 手机端用的新接口：convert_url3 返回 {"code":200,"url":"https://..."}。
    // 老 convert_url + response=url 是 PC 时代的纯文本接口，经常返回过期 CDN。
    const br = ctx?.preferHighBitrate ? '&br=320kmp3' : '';
    let audioQuality = ctx?.preferHighBitrate ? 'MP3 320kbps' : 'MP3';
    const url = `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(id)}&format=mp3${br}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': KUWO_UA, 'Referer': 'https://m.kuwo.cn/' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = (await res.text()).trim();
    let playable = '';
    try {
      const json = JSON.parse(text);
      if (Number(json.code) === 200) playable = String(json.url || '');
    } catch { if (/^https?:\/\//i.test(text)) playable = text; }
    if (!/^https?:\/\//i.test(playable)) return { ok: false, error: `酷我没有返回可播放地址：${text.slice(0, 80)}` };
    if (isKuwoPlaceholder(playable)) {
      const alt = await resolveKuwoPlaceholderFallback(rid, opts, ctx);
      if (alt?.ok) return alt;
      return { ok: false, error: '酷我当前只返回「仅在手机端播放」提示，且没有找到可替代的可播音源' };
    }

    // 会员曲未登录/无权限时 convert_url3 照样返回 200，但给的是十几秒试听。
    // 用 Content-Length 对照搜索结果里的时长兜底识别，避免把片段当完整歌曲播。
    const expectSec = Number(opts.duration || 0);
    if (expectSec > 30) {
      try {
        const head = await fetch(playable, { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS) });
        const bytes = Number(head.headers.get('content-length') || 0);
        if (bytes > 0 && expectSec > 0) audioQuality = `MP3 ${Math.round(bytes * 8 / expectSec / 1000)}kbps`;
        if (bytes > 0 && bytes < expectSec * 8000) {
          // 只标记，不拦截：试听也照常播，歌词/封面照常加载
          return { ok: true, url: playable, preview: true, quality: audioQuality, audioQuality,
            warning: `当前酷我账号没有会员权限，播放的是试听片段（${Math.round(bytes / 1024)}KB / 应约 ${expectSec} 秒）。` };
        }
      } catch { /* HEAD 失败不挡播放 */ }
    }
    return { ok: true, url: playable, quality: audioQuality, audioQuality };
  } catch (e) {
    return { ok: false, error: `取酷我地址失败: ${e.message}` };
  }
}

/**
 * 网易云热歌榜。
 */
async function hotNetease(opts = {}, ctx = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    // 热歌榜的 tracks 里带 mvId 的很少，MV 模式下会一条都不剩；
    // MV 模式改取官方「最新 MV」列表，保证每个平台在两种模式下都有内容。
    if (opts.onlyMv) {
      const need = Math.min(50, page * pageSize);
      const j = await getJson(`https://music.163.com/api/mv/first?limit=${need}`, neteaseHeaders(ctx));
      const raw = Array.isArray(j?.data) ? j.data : [];
      const start = (page - 1) * pageSize;
      const slice = raw.slice(start, start + pageSize);
      const songs = slice.filter((s) => s?.id).map((s) => ({
        platform: 'netease',
        id: String(s.id),
        title: String(s.name || ''),
        artist: (Array.isArray(s.artists) && s.artists.length ? s.artists : [{ name: s.artistName }])
          .map((a) => a.name).filter(Boolean).join('/'),
        duration: Number(s.duration) || 0,
        hasMv: true,
        mvId: String(s.id),
        album: (s.alias || [])[0] || '',
        cover: httpsUrl(s.cover),
      }));
      return { ok: true, songs, hasMore: start + pageSize < raw.length };
    }
    const json = await getJson('https://music.163.com/api/playlist/detail?id=3778678', neteaseHeaders(ctx));
    const raw = json?.result?.tracks || [];
    const start = (page - 1) * pageSize;
    const slice = raw.slice(start, start + pageSize);
    const songs = slice.map((s) => ({
      platform: 'netease',
      id: String(s.id),
      title: s.name || '',
      artist: (s.ar || s.artists || []).map((a) => a.name).join('/'),
      duration: Math.round((s.dt || s.duration || 0) / 1000),
      hasMv: Number(s.mv) > 0,
      mvId: Number(s.mv) > 0 ? String(s.mv) : null,
      album: s.al?.name || s.album?.name || '',
      cover: httpsUrl(s.al?.picUrl || s.album?.picUrl),
    }));
    return { ok: true, songs: opts.onlyMv ? songs.filter((s) => s.hasMv) : songs, hasMore: start + pageSize < raw.length };
  } catch (e) {
    return { ok: false, error: '网易云热门榜失败: ' + e.message };
  }
}

/**
 * 酷我热歌榜。
 */
async function hotKuwo(opts = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  const qs = new URLSearchParams({
    from: 'pc', fmt: 'json', pn: String(page - 1), rn: String(pageSize),
    type: 'bang', data: 'content', id: '93',
  });
  try {
    const res = await fetch('http://kbangserver.kuwo.cn/ksong.s?' + qs, {
      headers: { 'User-Agent': KUWO_UA, Accept: '*/*' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, error: '酷我热门榜 HTTP ' + res.status };
    const json = JSON.parse(await res.text());
    const list = Array.isArray(json.musiclist) ? json.musiclist : [];
    const songs = list.map((it) => {
      let id = String(it.id || it.MUSICRID || '');
      if (id.startsWith('MUSIC_')) id = id.slice(6);
      const mvId = it.mvpayinfo?.vid && String(it.mvpayinfo.vid) !== '0' ? String(it.mvpayinfo.vid) : null;
      let cover = it.web_albumpic_short || it.albumpic || '';
      if (cover && !/^https?:/i.test(cover)) cover = 'https://img1.kuwo.cn/star/albumcover/' + cover;
      return {
        platform: 'kuwo', id,
        title: unescapeHtml(it.name || it.SONGNAME),
        artist: unescapeHtml(it.artist || it.ARTIST || '未知'),
        duration: Number(it.song_duration || it.DURATION || 0),
        hasMv: !!mvId, mvId, album: unescapeHtml(it.album || ''),
        cover: httpsUrl(cover),
      };
    }).filter((s) => s.id && s.title);
    return { ok: true, songs: opts.onlyMv ? songs.filter((s) => s.hasMv) : songs, hasMore: list.length >= pageSize };
  } catch (e) {
    return { ok: false, error: '酷我热门榜失败: ' + e.message };
  }
}

/**
 * 核对酷我登录账号有没有会员权限。
 * 酷我对会员曲的 convert_url3 仍会返回 200，但给的是十几秒试听片段，
 * 所以不能只看「拿到 URL」就当可播，必须先查账号权益。
 */
async function checkKuwoVip(ctx = {}) {
  const cookie = String(ctx.cookie || '');
  if (!cookie) return { ok: false, loggedIn: false, vip: false, error: '未登录酷我账号' };
  let csrf = /(?:^|;\s*)kw_token=([^;]+)/.exec(cookie)?.[1] || '';
  let effectiveCookie = cookie;
  // 网页版接口要 csrf（kw_token）。登录时未必写到 Cookie，先访问主页让服务端下发。
  if (!csrf) {
    try {
      const home = await fetch('https://www.kuwo.cn/', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Cookie: cookie },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const setCookie = home.headers.get('set-cookie') || '';
      csrf = /(?:^|;\s*)kw_token=([^;]+)/.exec(setCookie)?.[1] || '';
      if (csrf) effectiveCookie = `${cookie}; kw_token=${csrf}`;
    } catch { /* 主页拿不到就算未确认 */ }
  }
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    Referer: 'https://www.kuwo.cn/',
    Cookie: effectiveCookie,
    ...(csrf ? { csrf } : {}),
  };
  const parseVip = (j) => {
    const d = j?.data || j;
    const level = Number(d?.vipLevel || d?.vip_level || d?.vipInfo?.vipLevel || 0);
    const vip = !!(d?.vip || d?.isVip || d?.vipInfo?.vip || d?.vipInfo?.isVip
      || d?.userVipInfo?.vip || d?.userVipInfo?.isVip || level > 0
      || (d?.vipInfo?.vipEndTime && new Date(d.vipInfo.vipEndTime).getTime() > Date.now()));
    return vip;
  };
  try {
    const res = await fetch('https://www.kuwo.cn/api/www/account/userBaseInfo', {
      headers, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const j = await res.json().catch(() => null);
    if (j?.success && j?.data) return { ok: true, loggedIn: true, vip: parseVip(j), raw: j.data };
    if (j?.message) return { ok: false, loggedIn: true, vip: false, error: String(j.message), raw: j };
  } catch { /* 换下一个接口 */ }
  return { ok: false, loggedIn: true, vip: false, error: '无法确认酷我会员状态' };
}

/** 网易云分享链接/口令 → 一条可点播结果 */
async function parseLinkNetease(link, opts = {}, ctx = {}) {
  const text = String(link || '');
  const id = /[?&#/]id=(\d+)/.exec(text)?.[1] || /\/song\/(\d+)/.exec(text)?.[1] || '';
  if (id) {
    try {
      const j = await getJson(`https://music.163.com/api/song/detail?ids=[${id}]`, neteaseHeaders(ctx));
      const s = j?.songs?.[0];
      if (s?.name) {
        const mv = Number(s.mv) || 0;
        return { ok: true, song: {
          platform: 'netease', id: String(s.id || id), title: s.name,
          artist: (s.artists || []).map((a) => a.name).filter(Boolean).join('/') || '未知',
          duration: Math.round((s.duration || 0) / 1000),
          cover: httpsUrl(s.album?.picUrl || ''), hasMv: mv > 0, mvId: mv ? String(mv) : null,
        } };
      }
    } catch { /* 走分享文案兜底 */ }
  }
  const kw = shareTitle(text);
  if (!kw) return { ok: false, error: '无法从链接里识别网易云歌曲' };
  const r = await searchNetease(kw, { page: 1, pageSize: 5 }, ctx);
  return r.ok && r.songs?.length ? { ok: true, song: r.songs[0] } : { ok: false, error: '没有找到链接对应的网易云歌曲' };
}

/** 酷我分享链接/口令 → 一条可点播结果 */
async function parseLinkKuwo(link, opts = {}, ctx = {}) {
  const text = String(link || '');
  const id = /(?:musicId|rid|mid)=(\d+)/.exec(text)?.[1]
    || /play_detail\/(\d+)/.exec(text)?.[1]
    || /\/(\d{6,})(?:\?|$)/.exec(text)?.[1] || '';
  if (id) {
    try {
      const r = await fetch(`https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${id}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)', Referer: 'https://www.kuwo.cn/' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const info = (await r.json().catch(() => null))?.data?.songinfo;
      if (info?.name) {
        return { ok: true, song: {
          platform: 'kuwo', id: String(info.id || id), title: info.name,
          artist: info.artist || info.artistName || '未知',
          duration: Number(info.duration) || 0, cover: httpsUrl(info.pic || info.albumpic || ''),
          hasMv: String(info.mkvNsig1 || '') !== '0' && !!info.mkvRid,
          mvId: info.mkvRid && info.mkvRid !== 'MV_0' ? String(info.mkvRid).replace(/^MV_/, '') : null,
        } };
      }
    } catch { /* 走分享文案兜底 */ }
  }
  const kw = shareTitle(text);
  if (!kw) return { ok: false, error: '无法从链接里识别酷我歌曲' };
  const r = await searchKuwo(kw, { page: 1, pageSize: 5 }, ctx);
  return r.ok && r.songs?.length ? { ok: true, song: r.songs[0] } : { ok: false, error: '没有找到链接对应的酷我歌曲' };
}

module.exports = {
  searchNetease, searchNeteaseMv, searchKuwo, hotNetease, hotKuwo, checkKuwoVip,
  parseLinkNetease, parseLinkKuwo,
  resolveMvUrl, resolveNeteaseAudioUrl, resolveKuwoAudioUrl, durationClose, hasVocals,
  parseAudioBitrate, isHighBitrateAudio,
  biliCandidateScore, suggestedLyricOffsetMs, cleanKeyword, unescapeHtml, baseSongTitle, sameSongTitle,
};