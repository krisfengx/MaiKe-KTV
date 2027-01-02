<template>
  <div ref="el" class="video-stage">
    <!-- 这块区域会被原生子窗口覆盖；无片源时隐藏原生窗口，露出这个占位提示 -->
    <div v-if="!active" class="video-placeholder" :class="{ audio: audio }">
      <template v-if="audio">
        <!-- 音频模式：用当前封面做毛玻璃背景，避免大片纯黑 -->
        <div v-if="song?.cover && !coverFailed" class="audio-bg" :style="{ backgroundImage: coverCssUrl(song.cover), filter: 'blur(' + audioBgBlur + 'px) saturate(1.5) brightness(.88)', opacity: audioBgOpacity }"></div>
        <div v-if="song?.cover && !coverFailed" class="audio-bg-mask"></div>
        <!-- 无 MV 音频：左右分栏播放器样式（左：唱片+封面/歌名，右：滚动歌词） -->
        <div class="audio-player" :class="{ full: fullscreen, single: !showLyrics }" :style="{ '--lyric-scale': lyricFontScale, '--vinyl-scale': vinylScale }">
          <div class="vinyl-side">
            <div class="vinyl" :class="{ spinning: playing }">
              <img v-if="song?.cover && !coverFailed" class="vinyl-cover" :src="song.cover" alt="" @error="coverFailed = true" />
              <Icon v-else name="music" :size="54" class="vinyl-fallback" :stroke-width="1.3" />
            </div>
            <div class="audio-meta">
              <div class="ph-title">{{ song?.name || song?.title || '正在播放音频' }}</div>
              <div class="ph-sub">{{ song?.singer || song?.artist || '当前曲目没有 MV' }}</div>
            </div>
          </div>
          <div v-if="showLyrics" ref="lyricSideRef" class="lyrics-side" @wheel.prevent="onLyricWheel">
            <div v-if="lyricWindow.length" class="lyric-lines"
              :style="{ '--lyric-color': lyricColor, '--lyric-next': lyricNextColor }">
              <div
                v-for="l in lyricWindow"
                :key="l.index"
                class="lyric-line"
                :class="{ cur: l.index === lyricIndex, near: Math.abs(l.index - lyricIndex) === 1, 'has-pitch': pitchDetect && l.index === lyricIndex && wordSpansFor(l.index).some(w => w.pitch) }"
                @click="onLyricClick(l)"
              >
                <template v-if="l.index === lyricIndex && wordSpansFor(l.index).length">
                  <span
                    v-for="(w, i) in wordSpansFor(l.index)"
                    :key="i"
                    class="w-word"
                    :class="'is-' + w.state"
                    :style="{ '--fill': (w.progress * 100).toFixed(1) + '%' }"
                  >{{ w.text }}<sub v-if="w.pitch" class="w-pitch" :class="w.pitch.tone">{{ w.pitch.name }}</sub></span>
                </template>
                <template v-else>{{ l.text }}</template>
              </div>
            </div>
            <div v-else class="lyrics-empty">{{ lyricStatus || '暂无歌词' }}</div>
            <div v-if="pitchDetect && pitchStatus" class="pitch-status">{{ pitchStatus }}</div>
          </div>
        </div>
      </template>
      <template v-else>
        <Icon name="music" :size="54" class="ph-icon" :stroke-width="1.3" />
        <div class="ph-title">从右侧曲库点一首歌</div>
        <div class="ph-sub">单击选中 · 双击点歌 · 右键更多；画面里的歌词可随时用「词」开关</div>
        <button class="qr-entry" @click="$emit('openLan')">
          <img v-if="lanInfo.running" :src="qrUrl" alt="手机点歌二维码" />
          <Icon v-else name="smartphone" :size="28" />
          <span>{{ lanInfo.running ? '手机扫码点歌' : '开启手机点歌' }}</span>
        </button>
      </template>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  active: { type: Boolean, default: false },
  audio: { type: Boolean, default: false },
  song: { type: Object, default: null },
  lanInfo: { type: Object, default: () => ({ running: false, port: 8088 }) },
  lyricLine: { type: String, default: '' },
  nextLine: { type: String, default: '' },
  lyricLines: { type: Array, default: () => [] },
  lyricIndex: { type: Number, default: -1 },
  lyricStatus: { type: String, default: '' },
  lyricWords: { type: Array, default: () => [] },
  lyricPitch: { type: Array, default: () => [] },
  pitchDetect: { type: Boolean, default: false },
  pitchStatus: { type: String, default: '' }, // 音高分析进度/失败原因：分析中或无缓存时给用户明确反馈
  lyricTime: { type: Number, default: 0 },
  lyricOffsetMs: { type: Number, default: 0 }, // 与 ASS/歌词条共用的歌词偏移
  lyricColor: { type: String, default: '#27cca4' },
  lyricNextColor: { type: String, default: '#96acce' },
  lyricFontScale: { type: Number, default: 1 },
  vinylScale: { type: Number, default: 1 },
  audioBgBlur: { type: Number, default: 42 },
  audioBgOpacity: { type: Number, default: 1 },
  playing: { type: Boolean, default: false },
  showLyrics: { type: Boolean, default: true },
  fullscreen: { type: Boolean, default: false },
})
const emit = defineEmits(['openLan', 'seekLine'])
// 封面加载失败时显示唱片占位图标，而不是把 img 隐藏后留一个黑盘
const coverFailed = ref(false)
watch(() => props.song?.cover, () => { coverFailed.value = false })
// 本地封面路径可能含空格/括号（如 "歌名 (Live).jpg"），CSS url() 必须加引号，否则背景图整条失效
function coverCssUrl(u) {
  return 'url("' + String(u || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '")'
}
const qrUrl = computed(() => (props.lanInfo?.running ? `http://127.0.0.1:${props.lanInfo.port}/api/qr.svg` : ''))
/** 音频播放器右侧歌词窗口：按可用高度自适应行数，当前行始终居中 */
const lyricSideRef = ref(null)
const lyricWindowSize = ref(5)
const smoothTime = ref(0)
const manualCenter = ref(null)
let lyricLockTimer = null
let smoothBase = 0
let smoothBaseAt = 0
let smoothRaf = 0
function stopSmooth() {
  if (smoothRaf) cancelAnimationFrame(smoothRaf)
  smoothRaf = 0
}
function tickSmooth(now) {
  if (!props.playing) { stopSmooth(); return }
  const est = smoothBase + (now - smoothBaseAt)
  const limit = props.song?.duration ? Number(props.song.duration) * 1000 : Infinity
  smoothTime.value = Math.max(0, Math.min(est, limit))
  smoothRaf = requestAnimationFrame(tickSmooth)
}
watch(() => props.lyricTime, (t) => {
  const n = Number(t) || 0
  const now = performance.now()
  // 状态时间每 250ms 才来一次，可能比本地插值略慢；小幅回退时不倒跳，避免字已经亮过又闪回
  const est = smoothTime.value
  if (props.playing && est > n && est - n < 600) {
    smoothBase = est
  } else {
    smoothBase = n
  }
  smoothBaseAt = now
  if (!props.playing) smoothTime.value = n
})
watch(() => props.song?.id, () => { manualCenter.value = null; clearTimeout(lyricLockTimer) })
watch(() => props.lyricFontScale, () => { requestAnimationFrame(() => updateLyricWindowSize()) })
watch(() => props.playing, (playing) => {
  if (playing) {
    smoothBase = Number(props.lyricTime) || 0
    smoothBaseAt = performance.now()
    if (!smoothRaf) smoothRaf = requestAnimationFrame(tickSmooth)
  } else {
    stopSmooth()
    smoothTime.value = Number(props.lyricTime) || 0
  }
}, { immediate: true })
onBeforeUnmount(() => { stopSmooth(); clearTimeout(lyricLockTimer) })

/**
 * 逐字进度。MV 模式的 ASS 字幕用 \kf 在每个字内部做连续扫色，
 * 这里按同样的口径算出 0~1 的 progress，让音频模式也是逐帧扫色，
 * 不再是一个字到点才整字变色。
 */
const pitchByTime = computed(() => {
  const map = new Map()
  if (!props.pitchDetect) return map
  for (const n of props.lyricPitch || []) {
    if (n?.pitch && String(n.text || '').trim()) map.set(Math.round(Number(n.t) || 0), n.pitch)
  }
  return map
})

function wordSpansFor(index) {
  const row = props.lyricWords?.[index]
  if (!row || !Array.isArray(row.words) || !row.words.length) return []
  const t = (Number(smoothTime.value) || 0) + (Number(props.lyricOffsetMs) || 0)
  return row.words.map((w) => {
    const start = Number(w.t) || 0
    const dur = Math.max(1, Number(w.d) || 0)
    const progress = Math.max(0, Math.min(1, (t - start) / dur))
    const p = (props.pitchDetect && String(w.text || '').trim())
      ? pitchByTime.value.get(Math.round(start)) : null
    const cents = Number(p?.cents) || 0
    return {
      text: w.text,
      progress,
      state: progress >= 1 ? 'done' : progress > 0 ? 'now' : 'todo',
      pitch: p ? { ...p, tone: cents < -25 ? 'flat' : cents > 25 ? 'sharp' : 'exact' } : null,
    }
  })
}

function clampLyricCenter(v, len) {
  return Math.max(0, Math.min(Math.max(0, len - 1), v))
}

const lyricWindow = computed(() => {
  const lines = Array.isArray(props.lyricLines) ? props.lyricLines : []
  if (!lines.length) return []
  const idx = Number.isInteger(props.lyricIndex) ? props.lyricIndex : -1
  const size = Math.max(1, Math.min(lyricWindowSize.value, lines.length))
  const center = manualCenter.value !== null
    ? clampLyricCenter(manualCenter.value, lines.length)
    : (idx < 0 ? 0 : idx)
  const start = Math.max(0, Math.min(lines.length - size, center - Math.floor(size / 2)))
  return lines.slice(start, start + size).map((l, i) => ({
    index: start + i, text: l.text || '', time: Number(l.time) || 0,
  }))
})

function onLyricWheel(e) {
  const lines = Array.isArray(props.lyricLines) ? props.lyricLines : []
  if (lines.length <= 1) return
  const dir = Number(e.deltaY) > 0 ? 1 : -1
  const base = manualCenter.value !== null
    ? manualCenter.value
    : (Number.isInteger(props.lyricIndex) && props.lyricIndex >= 0 ? props.lyricIndex : 0)
  manualCenter.value = clampLyricCenter(base + dir, lines.length)
  // 停止滚动约 1.2 秒后自动回到当前正在唱的行，不长时间停在浏览位置
  clearTimeout(lyricLockTimer)
  lyricLockTimer = setTimeout(() => { manualCenter.value = null }, 1200)
}

function onLyricClick(l) {
  clearTimeout(lyricLockTimer)
  manualCenter.value = null
  emit('seekLine', Math.round((Number(l?.time) || 0) * 1000))
}

/** 根据歌词区实际高度和行距算出能显示的行数（取奇数，方便当前行居中） */
function updateLyricWindowSize() {
  const side = lyricSideRef.value
  if (!side) return
  const height = side.clientHeight
  if (!height) return
  const sample = side.querySelector('.lyric-line:not(.cur)') || side.querySelector('.lyric-line')
  let row
  if (sample) {
    const cs = getComputedStyle(sample)
    const fs = parseFloat(cs.fontSize) || 18
    const lh = parseFloat(cs.lineHeight) || fs * 1.35
    const list = side.querySelector('.lyric-lines')
    const gap = list ? parseFloat(getComputedStyle(list).rowGap) || 12 : 12
    row = lh + gap
  } else {
    const fs = Math.max(16, Math.min(26, window.innerWidth * 0.018))
    row = fs * 1.35 + Math.max(10, Math.min(18, window.innerWidth * 0.014))
  }
  let count = Math.floor((height - 12) / Math.max(22, row))
  count = Math.max(3, Math.min(19, count))
  if (count % 2 === 0) count -= 1
  if (count !== lyricWindowSize.value) lyricWindowSize.value = count
}
const el = ref(null)
let observer = null
let raf = 0

/** 把视频区的 CSS 像素矩形上报给主进程，由它摆放原生子窗口。 */
function reportBounds() {
  const node = el.value
  if (!node || !window.ktv) return
  const r = node.getBoundingClientRect()
  window.ktv.video.setBounds({
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.max(1, Math.round(r.height)),
  })
  updateLyricWindowSize()
}

function scheduleReport() {
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(reportBounds)
}

onMounted(() => {
  observer = new ResizeObserver(scheduleReport)
  observer.observe(el.value)
  window.addEventListener('resize', scheduleReport)
  scheduleReport()
})

onBeforeUnmount(() => {
  cancelAnimationFrame(raf)
  observer?.disconnect()
  window.removeEventListener('resize', scheduleReport)
})

// 有片源才显示原生视频窗口，否则露出 HTML 占位
watch(() => props.active, (on) => {
  if (!window.ktv) return
  window.ktv.video.setVisible(on)
  if (on) scheduleReport()
}, { immediate: true })

// 音频模式、歌词开关或歌词条数变化时，重新计算可见行数
watch(() => [props.audio, props.showLyrics, props.lyricLines.length, props.fullscreen], scheduleReport)
</script>

<style scoped>
.video-stage {
  position: relative;
  width: 100%;
  height: 100%;
  background: #000;
  border-radius: 11px;
  overflow: hidden;
  border: 1px solid var(--line);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .015);
}
.video-placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--dim);
  background:
    radial-gradient(circle at 50% 42%, color-mix(in srgb, var(--panel-3) 88%, transparent) 0%, var(--bg) 72%),
    linear-gradient(color-mix(in srgb, var(--line) 30%, transparent) 1px, transparent 1px),
    linear-gradient(90deg, color-mix(in srgb, var(--line) 30%, transparent) 1px, transparent 1px);
  background-size: auto, 48px 48px, 48px 48px;
}
.ph-icon { font-size: 56px; color: var(--line-2); }
.ph-title { font-size: 19px; color: var(--text-2); letter-spacing: .3px; }
.ph-sub { font-size: 13px; color: var(--dim-2); }
.audio-cover { width: 168px; height: 168px; object-fit: cover; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,.35); }
.video-placeholder.audio { display: block; padding: 0; overflow: hidden; }
.audio-bg {
  position: absolute; inset: -70px;
  background-size: cover; background-position: center;
  filter: blur(42px) saturate(1.5) brightness(.88);
  transform: scale(1.16);
  opacity: 1;
  pointer-events: none;
}
.audio-bg-mask {
  position: absolute; inset: 0; pointer-events: none;
  background:
    radial-gradient(ellipse at 24% 45%, rgba(6,10,16,.02) 0%, rgba(6,10,16,.16) 55%, rgba(6,10,16,.4) 100%),
    linear-gradient(90deg, rgba(6,10,16,.02) 0%, rgba(6,10,16,.1) 36%, rgba(6,10,16,.5) 60%, rgba(6,10,16,.62) 100%),
    linear-gradient(180deg, rgba(6,10,16,.06), rgba(6,10,16,.22));
}
.audio-player {
  position: absolute; inset: 0;
  display: grid; grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
  align-items: center; gap: clamp(20px, 5vw, 64px);
  padding: 28px clamp(24px, 6vw, 72px);
  box-sizing: border-box;
}
.audio-player.full { padding-bottom: 72px; }
.audio-player.single { grid-template-columns: 1fr; }
.audio-player.single .lyrics-side { display: none; }
.vinyl-side { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; min-width: 0; }
.vinyl {
  position: relative;
  width: calc(clamp(180px, 23vw, 320px) * var(--vinyl-scale, 1)); aspect-ratio: 1;
  border-radius: 50%;
  background:
    repeating-radial-gradient(circle at 50% 50%, #101010 0 3px, #1b1b1b 3px 5px),
    #111;
  box-shadow: 0 18px 50px rgba(0, 0, 0, .55), inset 0 0 0 2px rgba(255, 255, 255, .06);
  display: flex; align-items: center; justify-content: center;
  animation: vinyl-spin 18s linear infinite;
  animation-play-state: paused;
}
.vinyl.spinning { animation-play-state: running; }
.vinyl-cover {
  width: 62%; aspect-ratio: 1; border-radius: 50%;
  object-fit: cover; display: block;
  box-shadow: 0 0 0 4px rgba(0, 0, 0, .5);
}
.vinyl-fallback { color: var(--dim); font-size: clamp(36px, 5vw, 64px); }
@keyframes vinyl-spin { to { transform: rotate(360deg); } }
.audio-meta { text-align: center; min-width: 0; max-width: 100%; }
.audio-meta .ph-title { font-size: clamp(17px, 1.8vw, 24px); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.audio-meta .ph-sub { margin-top: 5px; font-size: clamp(12px, 1.2vw, 15px); color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lyrics-side { min-width: 0; height: 100%; display: flex; align-items: center; justify-content: flex-start; overflow: hidden; position: relative; }
.pitch-status {
  position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%);
  max-width: 92%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 3px 12px; border-radius: 999px;
  font-size: 12px; color: var(--text-2, #cbd5e1);
  background: rgba(0, 0, 0, .45); border: 1px solid rgba(255, 255, 255, .08);
  pointer-events: none;
}
.lyric-lines { display: flex; flex-direction: column; gap: clamp(10px, 1.4vw, 18px); width: 100%; }
.lyric-line {
  font-size: calc(clamp(16px, 1.8vw, 26px) * var(--lyric-scale, 1)); line-height: 1.35; color: var(--lyric-next, #b9c8dd);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  transition: color .22s ease, transform .22s ease, font-size .22s ease, opacity .22s ease;
  opacity: .88;
  cursor: pointer;
  text-shadow:
    -2px -2px 0 rgba(0,0,0,.9), 2px -2px 0 rgba(0,0,0,.9),
    -2px 2px 0 rgba(0,0,0,.9), 2px 2px 0 rgba(0,0,0,.9),
    0 2px 8px rgba(0,0,0,.6);
}
.lyric-line:hover { opacity: 1; color: var(--text, #fff); }
.lyric-line.near { color: var(--lyric-next, var(--dim)); opacity: 1; }
.lyric-line.cur {
  /* MV 的 ASS：白底（未唱白）+ 主题色已唱 + 3px 黑描边 + 轻阴影 */
  --lyric-sung: var(--lyric-color, var(--focus));
  --lyric-unsung: #ffffff;
  color: var(--lyric-sung);
  font-weight: 700; font-size: calc(clamp(22px, 2.5vw, 38px) * var(--lyric-scale, 1));
  opacity: 1; transform: scale(1.02); transform-origin: left center;
  /* 不能用 text-shadow 画粗描边：background-clip:text 时阴影会盖住扫色，整行变黑。
     用 drop-shadow 在外侧描边，和 ASS 一样描边在字后面。 */
  text-shadow: none;
  filter: drop-shadow(1.5px 1.5px 0 rgba(0,0,0,.9))
    drop-shadow(-1.5px 1.5px 0 rgba(0,0,0,.9))
    drop-shadow(1.5px -1.5px 0 rgba(0,0,0,.9))
    drop-shadow(-1.5px -1.5px 0 rgba(0,0,0,.9));
  animation: lyric-cur-in .26s ease-out;
}
.lyric-line.cur.has-pitch { overflow: visible; padding-top: 14px; }
/* progress 由 rAF 每帧写入 --fill，字内部平滑扫色；不要再加 transition 叠加延迟 */
.lyric-line.cur .w-word {
  position: relative;
  display: inline-block;
  color: transparent;
  background-image: linear-gradient(90deg,
    var(--lyric-sung) 0 var(--fill), var(--lyric-unsung) var(--fill) 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}
/* 逐字目标音高角标：定位在字正上方，不占字间空隙；偏高/偏低用冷暖色区分 */
.lyric-line.cur .w-word .w-pitch {
  position: absolute;
  left: 50%;
  bottom: 100%;
  transform: translateX(-50%);
  margin: 0 0 1px;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  vertical-align: super;
  background: none;
  color: #ffd166;
  -webkit-text-fill-color: #ffd166;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .9);
}
.lyric-line.cur .w-word .w-pitch.flat { color: #7ec8ff; -webkit-text-fill-color: #7ec8ff; }
.lyric-line.cur .w-word .w-pitch.sharp { color: #ff8a8a; -webkit-text-fill-color: #ff8a8a; }
@keyframes lyric-cur-in {
  from { opacity: .25; transform: translateY(10px) scale(1.02); }
  to { opacity: 1; transform: translateY(0) scale(1.02); }
}
.lyrics-empty { color: var(--dim); font-size: clamp(14px, 1.5vw, 20px); }
.qr-entry { display: flex; flex-direction: column; align-items: center; gap: 7px; margin-top: 10px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 12px; background: color-mix(in srgb, var(--panel-2) 85%, transparent); color: var(--text-2); }
.qr-entry:hover { border-color: var(--focus); color: var(--text); }
.qr-entry img { width: 96px; height: 96px; object-fit: contain; background: #fff; border-radius: 6px; }
</style>
