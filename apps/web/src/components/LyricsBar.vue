<template>
  <div class="lyrics" :class="{ empty: !lines.length }"
    :style="{ '--lyric-color': lyricColor, '--lyric-next': lyricNextColor }">
    <template v-if="lines.length">
      <div class="cur" :class="{ dim: !playing, gap: !wordSpans && !currentText }">
        <template v-if="!wordSpans && !currentText">
          <i class="gap-dot"></i><i class="gap-dot"></i><i class="gap-dot"></i>
        </template>
        <template v-else-if="wordSpans">
          <span
            v-for="(w, i) in wordSpans"
            :key="i"
            class="w-word"
            :class="'is-' + w.state"
            :style="{ '--fill': (w.progress * 100).toFixed(1) + '%' }"
          >{{ w.text }}</span>
        </template>
        <template v-else>{{ currentText }}</template>
      </div>
      <div class="next" v-if="nextText">{{ nextText }}</div>
    </template>
    <template v-else>
      <div class="placeholder">{{ status }}</div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'

const emit = defineEmits(['line', 'lines'])

const props = defineProps({
  songId: { type: String, default: '' },
  time: { type: Number, default: 0 },       // 毫秒
  // 歌词偏移（毫秒），与 ASS 字幕共用同一个设置：正数=歌词延后
  offsetMs: { type: Number, default: 0 },
  playing: { type: Boolean, default: false },
  // auto：有逐字用逐字、缺失回退逐行；word/line：强制模式（强制逐字时缺失仍回退逐行）
  lyricMode: { type: String, default: 'auto' },
  lyricColor: { type: String, default: '#27cca4' },
  lyricNextColor: { type: String, default: '#96acce' },
})

const bridge = window.ktv || {}
const lines = ref([])      // [{ time: 秒, text }]
const wordLines = ref([])  // 逐字时间轴：[{ time:毫秒, duration, words:[{t,d,text}] }]
const alignedLines = ref([]) // 与 lines 一一对应；逐字行是原词数据，制作人员行是 null（静态显示）
const rawLrc = ref('')     // 原始逐行歌词（模式切换时不用再请求）
const wordLevel = ref(false) // 平台是否真的提供了逐字时间轴（不是从 LRC 推出来的）
const status = ref('')
const loadingFor = ref('')

// 状态时间每 250ms 才推一次；和 MV 的 ASS 一样按帧插值，逐字扫色才不会一格一格跳。
const smoothTime = ref(Number(props.time) || 0)
let smoothBase = 0
let smoothBaseAt = 0
let smoothRaf = 0
function stopSmooth() {
  if (smoothRaf) cancelAnimationFrame(smoothRaf)
  smoothRaf = 0
}
function tickSmooth(now) {
  if (!props.playing) { stopSmooth(); return }
  smoothTime.value = smoothBase + (now - smoothBaseAt)
  smoothRaf = requestAnimationFrame(tickSmooth)
}
watch(() => props.time, (t) => {
  const n = Number(t) || 0
  const est = smoothTime.value
  // 小幅回退时保持本地插值，避免已经扫过的字又闪回去
  smoothBase = (props.playing && est > n && est - n < 600) ? est : n
  smoothBaseAt = performance.now()
  if (!props.playing) smoothTime.value = n
}, { immediate: true })
watch(() => props.playing, (playing) => {
  if (playing) {
    smoothBase = Number(props.time) || 0
    smoothBaseAt = performance.now()
    if (!smoothRaf) smoothRaf = requestAnimationFrame(tickSmooth)
  } else {
    stopSmooth()
    smoothTime.value = Number(props.time) || 0
  }
}, { immediate: true })
onBeforeUnmount(stopSmooth)

/** 真正用于匹配歌词的时间：播放时间 + 用户设置的偏移（与 ASS 同一套符号） */
const lyricTime = computed(() => smoothTime.value + (Number(props.offsetMs) || 0))

/** 解析 LRC。支持一行多个时间标签，也忽略元信息行（[ar:] 之类）。 */
function parseLrc(text) {
  let raw = String(text || '')
  // 兼容网易云新歌词格式：部分行是 {"t":毫秒,"c":[{"tx":"..."}]} 的 JSON（其余仍是标准 LRC）
  const rawLines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let converted = 0
  const merged = rawLines.map((line) => {
    if (!line.startsWith('{')) return line
    try {
      const o = JSON.parse(line)
      if (!o || typeof o.t !== 'number' || !Array.isArray(o.c)) return line
      const content = o.c.map((x) => (x && x.tx) || '').join('').trim()
      converted++
      if (!content) return ''
      const ms = Math.max(0, Math.round(o.t))
      const m = Math.floor(ms / 60000)
      const s = Math.floor((ms % 60000) / 1000)
      const cs = Math.floor((ms % 1000) / 10)
      return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}]${content}`
    } catch { return line }
  })
  if (converted) raw = merged.filter(Boolean).join('\n')
  const out = []
  const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
  for (const rawLine of raw.split(/\r?\n/)) {
    const tags = [...rawLine.matchAll(re)]
    if (!tags.length) continue
    const content = rawLine.replace(re, '').trim()
    if (!content) continue
    for (const t of tags) {
      const min = Number(t[1])
      const sec = Number(t[2])
      const frac = t[3] ? Number(('0.' + t[3])) : 0
      out.push({ time: min * 60 + sec + frac, text: content })
    }
  }
  out.sort((a, b) => a.time - b.time)
  return out
}

/** 是否使用逐字数据：只在模式允许、平台确实有逐字时间轴时使用 */
const preferWords = computed(() => {
  if (props.lyricMode === 'line' || !wordLines.value.length) return false
  return props.lyricMode === 'word' || wordLevel.value === true
})

/** 用当前模式把原始歌词重建为展示行 + 当前行索引（切模式不用重新请求） */
function rebuild() {
  const parsed = parseLrc(rawLrc.value)
  if (preferWords.value) {
    // 平台逐字时间轴的行首时间比 LRC 更准（网易云 LRC 偶尔早 1 秒左右），
    // 逐行文本也跟着逐字的首字时间走，歌词条和音频分栏才能严格对齐演唱。
    const fromWords = wordLines.value
      .map((L) => ({ time: (Number(L.time) || 0) / 1000, text: (L.words || []).map((w) => w.text || '').join('').trim(), row: L }))
      .filter((x) => x.text)
    if (fromWords.length) {
      // 严格以逐字源为准：源里有什么就显示什么，不从 LRC 补任何行
      lines.value = fromWords.map(({ time, text }) => ({ time, text }))
      alignedLines.value = fromWords.map((x) => x.row)
    } else {
      lines.value = parsed
      alignedLines.value = []
    }
  } else {
    // 逐行模式 / 平台没有逐字：老老实实用 LRC 时间轴
    lines.value = parsed
    alignedLines.value = []
  }
}

async function load(songId) {
  lines.value = []
  alignedLines.value = []
  rawLrc.value = ''
  wordLines.value = []
  wordLevel.value = false
  if (!songId) { status.value = '点歌后显示歌词'; return }
  loadingFor.value = songId
  status.value = '正在获取歌词…'
  try {
    const r = await bridge.lyrics.get(songId)
    if (loadingFor.value !== songId) return      // 期间切歌了，丢弃结果
    if (r.ok) {
      rawLrc.value = String(r.lrc || '')
      wordLines.value = Array.isArray(r.words) ? r.words : []
      wordLevel.value = r.wordLevel === true
      rebuild()
      status.value = lines.value.length ? '' : '歌词格式无法解析'
    } else {
      status.value = r.error || '没有歌词'
    }
  } catch (e) {
    status.value = '歌词获取失败：' + e.message
  }
}

/** 当前行：最后一条 time <= 当前播放时间 */
const currentIndex = computed(() => {
  const t = lyricTime.value / 1000
  let idx = -1
  for (let i = 0; i < lines.value.length; i++) {
    if (lines.value[i].time <= t) idx = i
    else break
  }
  return idx
})
const currentText = computed(() => (currentIndex.value >= 0 ? lines.value[currentIndex.value].text : ''))

/**
 * 当前这一行的**逐字**时间轴。拿不到（老缓存/平台没提供）就返回 null，
 * 界面回退成整行高亮。
 */
const currentWords = computed(() => {
  if (!preferWords.value) return null
  const t = lyricTime.value
  let best = null
  for (const L of wordLines.value) {
    if (L.time <= t) best = L
    else break
  }
  if (!best) return null
  // 这一行过去太久就不显示了，避免和"当前行"错位
  const end = best.time + (best.duration || 5000)
  return t > end + 1500 ? null : best
})

/** 每个字的状态：done 已唱 / now 正在唱 / todo 未唱 */
const wordSpans = computed(() => {
  const L = currentWords.value
  if (!L) return null
  const t = lyricTime.value
  return L.words.map((w) => {
    const start = Number(w.t) || 0
    const dur = Math.max(1, Number(w.d) || 0)
    const progress = Math.max(0, Math.min(1, (t - start) / dur))
    return {
      text: w.text,
      progress,
      state: progress >= 1 ? 'done' : progress > 0 ? 'now' : 'todo',
    }
  })
})
const nextText = computed(() => {
  const n = currentIndex.value + 1
  return n < lines.value.length ? lines.value[n].text : ''
})

watch(() => props.songId, (id) => load(id), { immediate: true })
// 用户在设置里切换逐行/逐字：直接用已缓存的原始歌词重建，无需重新联网
watch(() => props.lyricMode, () => { if (rawLrc.value) rebuild() })

// 后台把老缓存升级成真逐字（如酷狗 KRC / 网易云 yrc）后，重新取一次歌词
let offWordsReady = null
onMounted(() => {
  offWordsReady = bridge.lyrics?.onWordsReady?.((id) => {
    if (id === props.songId) load(id)
  }) || null
})
onBeforeUnmount(() => offWordsReady?.())
// 把当前歌词行（以及下一行预览）抛给上层 —— 上层会把它送进 libVLC marquee 画到视频画面上，
// 音频播放时也用它渲染舞台里的歌词叠层
watch([currentText, nextText], () => emit('line', currentText.value || '', nextText.value || ''), { immediate: true })
// 音频播放器左右分栏歌词需要完整歌词列表 + 当前行索引
watch([lines, currentIndex, status, preferWords], () => {
  const alignedWords = preferWords.value ? alignedLines.value : []
  emit('lines', lines.value, currentIndex.value, status.value, alignedWords, preferWords.value)
}, { immediate: true, deep: true })
</script>

<style scoped>
.lyrics {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 6px; padding: 10px 20px; min-height: 86px;
  background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
  text-align: center; overflow: hidden;
}
.lyrics.empty { color: var(--dim); }

.cur {
  /* 和 MV 的 ASS 字幕同款：未唱白、已唱主题色，字内部连续扫色 */
  --lyric-sung: var(--lyric-color, var(--focus));
  --lyric-unsung: #ffffff;
  font-size: 22px; font-weight: 700; line-height: 1.3;
  color: var(--lyric-sung);
  text-shadow: none;
  filter: drop-shadow(1px 1px 0 rgba(0,0,0,.85))
    drop-shadow(-1px 1px 0 rgba(0,0,0,.85))
    drop-shadow(1px -1px 0 rgba(0,0,0,.85))
    drop-shadow(-1px -1px 0 rgba(0,0,0,.85));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
}
.cur.dim { color: var(--dim-2); text-shadow: none; }

/* 纯音乐段落（这一行没有歌词）：用三个呼吸点代替一个孤零零的「…」 */
.cur.gap { display: flex; align-items: center; justify-content: center; gap: 7px; }
.gap-dot {
  width: 6px; height: 6px; border-radius: 50%; background: var(--dim);
  animation: gapPulse 1.4s ease-in-out infinite;
}
.gap-dot:nth-child(2) { animation-delay: .2s; }
.gap-dot:nth-child(3) { animation-delay: .4s; }
@keyframes gapPulse {
  0%, 100% { opacity: .25; transform: scale(.8); }
  50% { opacity: .9; transform: scale(1); }
}

/* 逐字模式：progress 由 rAF 每帧写入 --fill，和 MV 的 \kf 扫色一致 */
.cur .w-word {
  color: transparent;
  background-image: linear-gradient(90deg,
    var(--lyric-sung) 0 var(--fill), var(--lyric-unsung) var(--fill) 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}
.next {
  font-size: 14px; color: var(--lyric-next, var(--dim));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
}
.placeholder { font-size: 13px; }
</style>
