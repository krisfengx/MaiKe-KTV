/**
 * 逐帧 F0 -> 逐字目标音高聚合
 * ==========================
 * 输入 Phonalyze detect.analyze() 的每帧 {time(秒), hz, confidence}
 * 与项目逐字歌词 [{time, duration, words:[{t, d, text}]}]（t/d 均为绝对毫秒），
 * 为每个字算出稳定的目标音高；证据不足时留 null，宁可不显示也不误标。
 */
'use strict';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MIN_HZ = 58;
const MAX_HZ = 1250;

/** Hz -> 音名 / MIDI / 相对最近半音的音分偏差 */
function hzToNote(hz, a4 = 440) {
  const v = Number(hz);
  if (!Number.isFinite(v) || v < MIN_HZ || v > MAX_HZ) return null;
  const exact = 69 + 12 * Math.log2(v / (Number(a4) || 440));
  const midi = Math.round(exact);
  const cents = Math.round((exact - midi) * 100);
  const name = `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
  return { hz: Math.round(v * 10) / 10, midi, name, cents };
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function semitoneDistance(a, b) {
  return Math.abs(12 * Math.log2(a / b));
}

/** 在八度模糊（同时出现 f0 与 f0/2 两簇）时，按置信度总和选出更可信的一簇。 */
function bestCluster(values, semitones) {
  let best = [];
  let bestScore = -1;
  for (const anchor of values) {
    const cluster = values.filter(f => semitoneDistance(f.hz, anchor.hz) <= semitones);
    const score = cluster.reduce((a, f) => a + Number(f.confidence) || 0, 0);
    if (score > bestScore || (score === bestScore && cluster.length > best.length)) {
      best = cluster;
      bestScore = score;
    }
  }
  return best;
}

/**
 * 把逐帧结果聚合到逐字歌词。
 * @param {Array} wordLines 逐字行
 * @param {Array|{frames:Array}} frames detect.analyze() 的结果或帧数组
 * @param {object} [opts]
 * @returns {{wordLines:Array, notes:Array, analyzedFrames:number}}
 */
function attachWordPitch(wordLines, frames, opts = {}) {
  const list = Array.isArray(frames) ? frames : (frames?.frames || []);
  const {
    minConfidence = 0.12,
    minFrames = 2,
    trimMs = 20,
    outlierSemitones = 2.5,
    a4 = 440,
  } = opts;

  const notes = [];
  const out = (Array.isArray(wordLines) ? wordLines : []).map((line, lineIndex) => ({
    ...line,
    words: (line.words || []).map((w, wordIndex) => {
      // 空白/分隔 token 不标音高，也不会把音高串到后面同时间戳的真字上
      if (!String(w.text || '').trim()) {
        notes.push({
          line: lineIndex, index: wordIndex,
          t: Number(w.t) || 0, d: Number(w.d) || 0, text: w.text || '', pitch: null,
        });
        return { ...w, pitch: null };
      }
      // 掐掉起音/尾音，减少相邻字串音
      const startSec = (Number(w.t) + trimMs) / 1000;
      const endSec = (Number(w.t) + Math.max(1, Number(w.d)) - trimMs) / 1000;
      const values = [];
      let sumConf = 0;
      for (const f of list) {
        if (!f || f.time < startSec || f.time > endSec) continue;
        if (!(f.hz >= MIN_HZ && f.hz <= MAX_HZ)) continue;
        if (!(Number(f.confidence) >= minConfidence)) continue;
        values.push(f);
        sumConf += Number(f.confidence);
      }
      let pitch = null;
      if (values.length >= minFrames) {
        // 先按置信度选出最可信的谐波簇，再在该簇内取中位数，
        // 避免 f0 与 f0/2 各占一半时中位数落在两簇之间把全部帧当异常滤掉。
        const inliers = bestCluster(values, outlierSemitones);
        if (inliers.length >= minFrames) {
          const hz = median(inliers.map((f) => f.hz));
          const note = hzToNote(hz, a4);
          if (note) pitch = { ...note, confidence: Math.round((sumConf / values.length) * 100) / 100 };
        }
      }
      notes.push({
        line: lineIndex,
        index: wordIndex,
        t: Number(w.t) || 0,
        d: Number(w.d) || 0,
        text: w.text || '',
        ...(pitch ? { pitch } : { pitch: null }),
      });
      return { ...w, pitch };
    }),
  }));

  // 八度一致性修正：某个字若与前后两字都相差约一个八度，且置信度明显更低，
  // 多半是伴奏低音/泛音造成的八度误判，按相邻字的八度纠正。
  for (let i = 1; i < notes.length - 1; i++) {
    const prev = notes[i - 1].pitch, cur = notes[i].pitch, next = notes[i + 1].pitch;
    if (!prev || !cur || !next) continue;
    const dPrev = cur.midi - prev.midi, dNext = cur.midi - next.midi;
    if (Math.abs(Math.abs(dPrev) - 12) <= 2
      && Math.abs(Math.abs(dNext) - 12) <= 2
      && Math.sign(dPrev) === Math.sign(dNext)
      && cur.confidence < Math.min(prev.confidence, next.confidence) - 0.05) {
      const fixed = hzToNote(cur.hz * (dPrev > 0 ? 0.5 : 2), a4);
      if (fixed) notes[i].pitch = { ...fixed, confidence: cur.confidence, corrected: true };
    }
  }
  let ni = 0;
  for (const line of out) {
    for (const w of line.words) w.pitch = notes[ni++]?.pitch || null;
  }
  return { wordLines: out, notes, analyzedFrames: list.length };
}

module.exports = { NOTE_NAMES, MIN_HZ, MAX_HZ, hzToNote, median, attachWordPitch };
