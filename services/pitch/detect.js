/**
 * 逐帧主导音高检测（移植自 Phonalyze 1.5.0 的 pitch.js，MIT 许可）
 * ================================================================
 * 算法：降采样到 ~10 kHz → 60 ms Hann 窗 / 16 ms 步长 FFT →
 *       谱峰 + 谐波模板匹配 → Viterbi 跨帧跟踪 → 连续 F0 曲线（Hz）。
 * 原文件为浏览器全局脚本，这里改为 CommonJS 模块供 Node 主进程调用。
 */
'use strict';

  const HOP = 0.016;
  const MIN_HZ = 58;
  const MAX_HZ = 1250;
  const HARMONIC_WEIGHTS = [0, 1, 0.82, 0.70, 0.57, 0.48, 0.41, 0.36, 0.32, 0.28, 0.25];
  const silence = () => ({ hz: 0, confidence: 0 });
  const distance = (a, b) => Math.abs(12 * Math.log2(a / b));

  // Reduce typical 44.1/48 kHz input to roughly 10 kHz. A windowed sinc filter
  // keeps cymbals and other high frequencies from folding into the melody.
  function makeResampler(rate) {
    if (!Number.isFinite(rate) || rate < 4000) throw new RangeError('Invalid sample rate');
    const step = Math.max(1, Math.round(rate / 10000));
    const half = 4 * step;
    const taps = new Float64Array(2 * half + 1);
    let sum = 0;
    for (let i = -half; i <= half; i++) {
      const x = i * Math.PI * 0.86 / step;
      const value = (x ? Math.sin(x) / x : 1) * (1 + Math.cos(i * Math.PI / half));
      taps[i + half] = value;
      sum += value;
    }
    for (let i = 0; i < taps.length; i++) taps[i] /= sum;
    function downsample(input) {
      if (step === 1) return input;
      const output = new Float32Array(Math.ceil(input.length / step));
      for (let j = 0; j < output.length; j++) {
        const start = j * step - half;
        const end = Math.min(taps.length, input.length - start);
        let v = 0;
        for (let k = Math.max(0, -start); k < end; k++) v += input[start + k] * taps[k];
        output[j] = v;
      }
      return output;
    }
    return { step, rate: rate / step, downsample };
  }

  // Reuse FFT buffers, twiddles and bit-reversed indices across every frame.
  function spectrum(rate,seconds=0.060) {
    const length = Math.round(rate * seconds);
    const size = 2 ** Math.ceil(Math.log2(1.5 * length));
    const real = new Float64Array(size);
    const imag = new Float64Array(size);
    const reverse = new Uint32Array(size);
    const window = new Float64Array(length);
    const cosine = new Float64Array(size / 2);
    const sine = new Float64Array(size / 2);
    const power = new Float64Array(size / 2);
    const binHz = rate / size;
    const first = Math.max(1, Math.floor(MIN_HZ / binHz));
    const last = Math.floor(Math.min(4200, rate * 0.43) / binHz);
    for (let i = 0; i < size; i++) {
      reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * (size >> 1));
    }
    for (let i = 0; i < size / 2; i++) {
      cosine[i] = Math.cos(-2 * Math.PI * i / size);
      sine[i] = Math.sin(-2 * Math.PI * i / size);
    }
    for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / length);

    function peaks(samples, center) {
      const start = Math.max(0, Math.min(center - (length >> 1), samples.length - length));
      const count = Math.min(length, samples.length);
      let mean = 0;
      for (let i = 0; i < count; i++) mean += samples[start + i];
      mean /= count;
      let rms2 = 0;
      real.fill(0);
      imag.fill(0);
      for (let i = 0; i < count; i++) {
        const x = (samples[start + i] - mean) * window[i];
        real[reverse[i]] = x;
        rms2 += x * x;
      }
      if (rms2 < length * 3e-8) return [];

      for (let half = 1; half < size; half *= 2) {
        const stride = size / (half * 2);
        for (let i = 0; i < size; i += half * 2) {
          for (let a = i, k = 0; a < i + half; a++, k += stride) {
            const b = a + half;
            const x = real[b] * cosine[k] - imag[b] * sine[k];
            const y = real[b] * sine[k] + imag[b] * cosine[k];
            real[b] = real[a] - x;
            imag[b] = imag[a] - y;
            real[a] += x;
            imag[a] += y;
          }
        }
      }
      let total = 0;
      for (let i = first - 1; i <= last + 1; i++) {
        power[i] = real[i] * real[i] + imag[i] * imag[i];
        total += power[i];
      }
      // For a sinusoid in a Hann window the interpolated peak accounts for
      // 2 * length / (3 * size) of the positive-frequency power.
      const unit = total * 2 * length / (3 * size);
      if (unit < 1e-8) return [];
      const result = [];
      for (let i = first; i <= last; i++) {
        const p = power[i];
        if (p < unit * 0.001 || p < power[i - 1] || p <= power[i + 1]) continue;
        // Fit a parabola in log power for sub-bin frequency and amplitude.
        const left = Math.log((power[i - 1] + 1e-24) / p);
        const right = Math.log((power[i + 1] + 1e-24) / p);
        const offset = 0.5 * (left - right) / (left + right || -1);
        const hz = (i + offset) * binHz;
        if (hz < MIN_HZ - 1) continue;
        const energy = Math.min(1, p * Math.exp(0.25 * (right - left) * offset) / unit);
        result.push({ hz, energy, weight: energy ** 0.4 });
      }
      result.sort((a, b) => b.energy - a.energy);
      if (result.length > 24) result.length = 24;
      return result;
    }
    return { length, peaks };
  }

  // 对齐 Phonalyze 桌面版 src/pitch.rs 的 evaluate(..., vocal=true)：
  // 对有人声伴奏的混音更严格，抑制八度跳变与五度伪根。
  function evaluateVocal(root, peaks) {
    let mask = 0, odd = 0, second = 0, third = 0, fourth = 0, fifth = 0;
    let score = 0, explained = 0, weight = 0, weightedHz = 0;
    for (const p of peaks) {
      const h = Math.round(p.hz / root);
      if (!h || h >= HARMONIC_WEIGHTS.length || (mask & (1 << h))) continue;
      const err = Math.abs(p.hz - h * root) / Math.min(0.31 * root, 8 + 0.016 * p.hz);
      if (err > 1) continue;
      const fit = 1 - err * err * 0.85;
      if (h % 2) odd += fit * p.energy;
      if (h === 2) second = fit * p.energy;
      if (h === 3) third = fit * p.energy;
      if (h === 4) fourth = fit * p.energy;
      if (h === 5) fifth = fit * p.energy;
      mask |= 1 << h;
      score += fit * p.weight * HARMONIC_WEIGHTS[h];
      explained += fit * p.energy;
      const w = fit * p.energy / (1 + p.hz / 1000);
      weightedHz += w * p.hz;
      weight += w * h;
    }
    if (explained < 0.32 || popcount(mask) < 2) return null;
    // 强 H2 + 已解析的 H3 建立 3:2 关系，可恢复缺失的 H1；单纯偶次谐波不降八度
    const pair = second > 0.15 * explained && third > 0.012 * explained
      && (mask & 16) !== 0 && odd < 0.5 * explained;
    // H3 也可能是高五度音的 H2，需要 H2/H4/H5 两侧独立支撑
    const thirdSeries = third > 0.4 * explained && second > 0.0015 * third
      && Math.min(fourth, fifth) > 0.003 * third && fourth + fifth > 0.02 * third;
    if (!(mask & 2)) {
      if (!(mask & 0xAAAA) || !(mask & 0x5555)) return null;
      if (!pair && !thirdSeries) score *= 0.89;
    }
    const hz = weightedHz / weight;
    if (pair || thirdSeries) {
      score *= 1.32;
    } else if (mask & 4) {
      // 弱奇次谐波区分真实基频与占优的二次谐波，但绝不只凭偶次谐波把音高减半
      if (odd < 0.5 * explained && odd > 0.006 * explained
        && ((mask & 2) !== 0 || popcount(mask & 0xAAAA) >= 2)) score *= 1.26;
    }
    return { hz, score, confidence: Math.min(1, (Math.sqrt(explained) - 0.24) / 0.75) };
  }

  function popcount(v) {
    let n = 0;
    while (v) { v &= v - 1; n++; }
    return n;
  }

  // Evaluate several possible fundamentals for each strong spectral peak.
  // This also recovers a weak or missing first harmonic in sung vowels.
  function candidates(peaks, vocal = false) {
    if (!peaks.length || peaks[0].energy < 0.08) return [];
    const list = [];
    for (let i = 0; i < Math.min(peaks.length, 12); i++) {
      for (let divisor = 1; divisor <= 4; divisor++) {
        const root = peaks[i].hz / divisor;
        if (root < MIN_HZ || root > MAX_HZ) continue;
        const cand = vocal ? evaluateVocal(root, peaks) : evaluateMix(root, peaks);
        if (!cand) continue;
        const { hz, score, confidence } = cand;
        const index = list.findIndex(c => Math.abs(c.hz - hz) < 0.012 * hz);
        if (index < 0) list.push({ hz, score, confidence });
        else if (score > list[index].score) list[index] = { hz, score, confidence };
      }
    }
    list.sort((a, b) => b.score - a.score);
    return list.slice(0, 6);
  }

  function evaluateMix(root, peaks) {
    let used = 0, score = 0, explained = 0, weight = 0, weightedHz = 0;
    let odd = 0, second = 0, third = 0, fourth = 0, fifth = 0;
    for (const p of peaks) {
      const h = Math.round(p.hz / root);
      if (!h || h >= HARMONIC_WEIGHTS.length || (used & (1 << h))) continue;
      const error = Math.abs(p.hz - h * root) / Math.min(0.31 * root, 8 + 0.016 * p.hz);
      if (error > 1) continue;
      const match = 1 - error * error * 0.85;
      if (h % 2) odd += match * p.energy;
      if (h === 2) second = match * p.energy;
      if (h === 3) third = match * p.energy;
      if (h === 4) fourth = match * p.energy;
      if (h === 5) fifth = match * p.energy;
      used |= 1 << h;
      score += match * p.weight * HARMONIC_WEIGHTS[h];
      explained += match * p.energy;
      const w = match * p.energy * h / (1 + p.hz / 1000);
      weightedHz += w * p.hz / h;
      weight += w;
    }
    if (explained < 0.15) return null;
    const pair = second > 0.15 * explained && third > 0.012 * explained &&
      fourth > 0 && odd < 0.5 * explained;
    // H3 coincides with H2 of the fifth above. Check the surrounding
    // partials just as in the desktop tracker before preferring that fifth.
    const thirdSeries = third > 0.4 * explained && second > 0.0015 * third &&
      Math.min(fourth, fifth) > 0.003 * third && fourth + fifth > 0.02 * third;
    if (!(used & 2)) {
      // Without a root, require both odd and even harmonics.
      if (!(used & 0b1010101000) || !(used & 0b10101010100)) return null;
      if (!pair && !thirdSeries) score *= 0.89;
    }
    const hz = weightedHz / weight;
    // In a mix a quiet bass note may be a subharmonic of a much louder
    // melody. Avoid this bias on clean, single-source harmonic stacks.
    if (pair || thirdSeries) {
      score *= 1.32;
    } else if (explained < 0.97) {
      if (hz < 170) score *= 0.4 + 0.6 * hz / 170;
      if (peaks[0].hz > root * 1.5 && peaks[0].energy > explained * 0.65) score *= 0.88;
    }
    return { hz, score, confidence: Math.min(1, (Math.sqrt(explained) - 0.24) / 0.75) };
  }

  function transition(hz, prevHz) {
    const jump = Math.max(0, distance(hz, prevHz) - 0.15);
    return Math.min(2, 0.28 * Math.min(jump, 2) + 0.09 * jump);
  }

  // Viterbi tracking over each voiced segment. A brief louder overtone need
  // not produce an octave spike, and glissandi are never snapped to notes.
  function track(paths, options, i) {
    const previous = paths[i - 1];
    for (const option of options) {
      let cost = Infinity;
      if (previous) {
        for (const p of previous) {
          const trial = p.cost + transition(option.hz, p.hz);
          if (trial < cost) {
            cost = trial;
            option.prev = p;
          }
        }
      }
      option.cost = Math.log(options[0].score / option.score) + (option.prev ? cost : 0);
    }
    paths[i] = options;
  }

  function trace(paths) {
    let best;
    for (let i = paths.length - 1; i >= 0; i--) {
      if (!best && paths[i].length) best = paths[i].reduce((a, b) => a.cost < b.cost ? a : b);
      const { hz, confidence } = best || silence();
      paths[i] = { time: i * HOP, hz, confidence };
      best = best && best.prev;
    }
    for (let i = 1; i < paths.length - 1; i++) {
      const a = paths[i - 1], b = paths[i], c = paths[i + 1];
      if (!a.hz && !c.hz) {
        b.hz = b.confidence = 0;
      } else if (a.hz && c.hz && distance(a.hz, c.hz) < 0.8 &&
                 (!b.hz || (distance(a.hz, b.hz) > 1 && distance(c.hz, b.hz) > 1))) {
        b.hz = Math.sqrt(a.hz * c.hz);
        b.confidence = 0.7 * Math.min(a.confidence, c.confidence);
      }
    }
  }

  /** 对齐 Phonalyze src/pitch.rs 的 reject_bleed：剔除伴奏周期性乐器的短促泄漏 */
  function rejectBleed(frames, energy) {
    // 先清掉 <64ms 的孤立尖峰，避免掩盖真正的休止
    let i = 0;
    while (i < frames.length) {
      if (frames[i].hz <= 0) { i++; continue; }
      const start = i;
      while (i < frames.length && frames[i].hz > 0) i++;
      if (i - start < 4) {
        for (let k = start; k < i; k++) frames[k].hz = frames[k].confidence = 0;
      }
    }
    i = 0;
    let previousEnd = null;
    while (i < frames.length) {
      if (frames[i].hz <= 0) { i++; continue; }
      const start = i;
      i++;
      while (i < frames.length && frames[i].hz > 0) i++;
      const len = i - start;
      const isolated = (previousEnd === null || start - previousEnd >= 10)
        && frames.slice(i, i + 10).every(f => f.hz === 0);
      previousEnd = i;
      const weak = len <= 8 && isolated && energy[start] && (() => {
        let voice = 0, backing = 0;
        for (let k = start; k < i; k++) { voice += energy[k][0]; backing += energy[k][1]; }
        return voice < backing * 0.22;
      })();
      if (weak) {
        for (let k = start; k < i; k++) frames[k].hz = frames[k].confidence = 0;
      }
    }
  }

  function analyze(samples, sampleRate, onProgress, opts = {}) {
    const resampler = makeResampler(sampleRate);
    const fft = spectrum(resampler.rate);
    const count = Math.ceil(samples.length / (sampleRate * HOP));
    const frames = new Array(count);
    if (onProgress) onProgress(0);
    const signal = resampler.downsample(samples);
    for (let i = 0; i < count; i++) {
      const center = Math.round(i * HOP * resampler.rate);
      const options = (opts.frameGate && !opts.frameGate(i))
        ? [] : candidates(fft.peaks(signal, center), !!opts.vocal);
      track(frames, options, i);
      if (onProgress && (i + 1) % 64 === 0) onProgress((i + 1) / (count + 1));
    }
    trace(frames);
    if (opts.bleedReject && opts.energy) rejectBleed(frames, opts.energy);
    if (onProgress) onProgress(1);
    return { frames, hop: HOP };
  }

  /**
   * 立体声人声模式（对齐 Phonalyze src/pitch.rs 的 vocals()）：
   * 用中置声道 (L+R)/2（人声通常居中）测音高，并用左右声道残差做串音门控。
   * ⚠️ 仅适用于已分离出的人声轨；直接用于未分离的歌曲混音容易把伴奏低音
   *    误判成低八度，因此当前管线默认走 analyze() 原版 Phonalyze 算法。
   */
  function analyzeStereo(left, right, sampleRate, onProgress) {
    const n = Math.min(left.length, right.length);
    const mid = new Float32Array(n);
    for (let i = 0; i < n; i++) mid[i] = (left[i] + right[i]) * 0.5;
    const count = Math.ceil(n / (sampleRate * HOP));
    const radius = Math.round(sampleRate / 50); // ±20ms
    const energy = new Array(count);
    for (let i = 0; i < count; i++) {
      const center = Math.round(i * HOP * sampleRate);
      const start = Math.max(0, center - radius);
      const end = Math.min(n, center + radius);
      let voice = 0, backing = 0;
      for (let j = start; j < end; j += 4) {
        const v = mid[j];
        voice += v * v;
        backing += (left[j] - v) ** 2 + (right[j] - v) ** 2;
      }
      energy[i] = [voice, backing * 0.5, end - start];
    }
    return analyze(mid, sampleRate, onProgress, {
      vocal: true,
      frameGate: (i) => {
        const [voice, backing, len] = energy[i] || [0, 0, 0];
        return !(voice < 0.025 * backing || voice < len * 0.000001);
      },
      bleedReject: true,
      energy,
    });
  }

  function createDetector(sampleRate) {
    const resampler = makeResampler(sampleRate);
    const fft = spectrum(resampler.rate);
    let previous = 0;
    return function detect(samples) {
      const input = samples.subarray(-fft.length * resampler.step);
      const signal = resampler.downsample(input);
      const options = candidates(fft.peaks(signal, signal.length >> 1));
      let best;
      let highest = 0;
      for (const option of options) {
        const score = previous ? option.score / (1 + 0.16 * transition(option.hz, previous)) : option.score;
        if (score > highest) {
          highest = score;
          best = option;
        }
      }
      previous = best ? best.hz : 0;
      return best ? { hz: best.hz, confidence: best.confidence } : silence();
    };
  }

  // Browser / older library entries without native chroma.
  function chroma(samples,rate) {
    const res=makeResampler(rate), signal=res.downsample(samples), fft=spectrum(res.rate,.25);
    const rows=Array.from({length:Math.ceil(samples.length/rate)},()=>Array(12).fill(0));
    for(let i=0;i+.5<=samples.length*4/rate;i++){
      const peaks=fft.peaks(signal,Math.round((i+.5)*res.rate/4));
      const bins=new Float64Array(12);
      for(const {hz,energy} of peaks) {
        if(hz>1550 || energy<peaks[0].energy*.004) continue;
        const n=69+12*Math.log2(hz/440), pc=Math.round(n)%12;
        bins[pc]=Math.max(bins[pc],energy**.4*(1-Math.abs(n-Math.round(n)))/(1+hz/1100));
      }
      const total=bins.reduce((a,b)=>a+b,0)||1;
      for(let j=0;j<12;j++)rows[i>>2][j]+=bins[j]/total;
    }
    return rows;
  }
  module.exports = { analyze, analyzeStereo, createDetector, chroma };

