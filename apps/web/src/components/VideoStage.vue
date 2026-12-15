<template>
  <div ref="el" class="video-stage">
    <!-- 这块区域会被原生子窗口覆盖；无片源时隐藏原生窗口，露出这个占位提示 -->
    <div v-if="!active" class="video-placeholder" :class="{ audio: audio }">
      <template v-if="audio">
        <!-- 无 MV 音频：左右分栏播放器样式（左：唱片+封面/歌名，右：滚动歌词） -->
        <div class="audio-player" :class="{ full: fullscreen, single: !showLyrics }">
          <div class="vinyl-side">
            <div class="vinyl" :class="{ spinning: playing }">
              <img v-if="song?.cover" class="vinyl-cover" :src="song.cover" alt="" @error="$event.target.style.display='none'" />
              <Icon v-else name="music" :size="54" class="vinyl-fallback" :stroke-width="1.3" />
            </div>
            <div class="audio-meta">
              <div class="ph-title">{{ song?.name || song?.title || '正在播放音频' }}</div>
              <div class="ph-sub">{{ song?.singer || song?.artist || '当前曲目没有 MV' }}</div>
            </div>
          </div>
          <div v-if="showLyrics" ref="lyricSideRef" class="lyrics-side">
            <div v-if="lyricWindow.length" class="lyric-lines"
              :style="{ '--lyric-color': lyricColor, '--lyric-next': lyricNextColor }">
              <div
                v-for="l in lyricWindow"
                :key="l.index"
                class="lyric-line"
                :class="{ cur: l.index === lyricIndex, near: Math.abs(l.index - lyricIndex) === 1 }"
              >{{ l.text }}</div>
            </div>
            <div v-else class="lyrics-empty">{{ lyricStatus || '暂无歌词' }}</div>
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
  lyricColor: { type: String, default: '#27cca4' },
  lyricNextColor: { type: String, default: '#96acce' },
  playing: { type: Boolean, default: false },
  showLyrics: { type: Boolean, default: true },
  fullscreen: { type: Boolean, default: false },
  // 全屏时底部控制条叠层高度：视频原生窗口让出这一条，避免控制条盖住画面
  bottomInset: { type: Number, default: 0 },
})
defineEmits(['openLan'])
const qrUrl = computed(() => (props.lanInfo?.running ? `http://127.0.0.1:${props.lanInfo.port}/api/qr.svg` : ''))
/** 音频播放器右侧歌词窗口：按可用高度自适应行数，当前行始终居中 */
const lyricSideRef = ref(null)
const lyricWindowSize = ref(5)
const lyricWindow = computed(() => {
  const lines = Array.isArray(props.lyricLines) ? props.lyricLines : []
  if (!lines.length) return []
  const idx = Number.isInteger(props.lyricIndex) ? props.lyricIndex : -1
  const size = Math.max(1, Math.min(lyricWindowSize.value, lines.length))
  const center = idx < 0 ? 0 : idx
  const start = Math.max(0, Math.min(lines.length - size, center - Math.floor(size / 2)))
  return lines.slice(start, start + size).map((l, i) => ({ index: start + i, text: l.text || '' }))
})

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
  const inset = Math.max(0, Number(props.bottomInset) || 0)
  window.ktv.video.setBounds({
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.max(1, Math.round(r.height - inset)),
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

// 全屏下控制条显示/隐藏时，同步调整视频窗口底边
watch(() => props.bottomInset, () => { if (props.active) scheduleReport() })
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
.video-placeholder.audio { display: block; padding: 0; }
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
  width: clamp(180px, 23vw, 320px); aspect-ratio: 1;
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
.lyrics-side { min-width: 0; height: 100%; display: flex; align-items: center; justify-content: flex-start; overflow: hidden; }
.lyric-lines { display: flex; flex-direction: column; gap: clamp(10px, 1.4vw, 18px); width: 100%; }
.lyric-line {
  font-size: clamp(16px, 1.8vw, 26px); line-height: 1.35; color: var(--dim-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  transition: color .22s ease, transform .22s ease, font-size .22s ease, opacity .22s ease;
  opacity: .7;
}
.lyric-line.near { color: var(--lyric-next, var(--dim)); opacity: .95; }
.lyric-line.cur {
  color: var(--lyric-color, var(--focus)); font-weight: 700; font-size: clamp(20px, 2.3vw, 34px);
  opacity: 1; transform: scale(1.02); transform-origin: left center;
  text-shadow: 0 0 18px color-mix(in srgb, var(--lyric-color, var(--focus)) 28%, transparent);
}
.lyrics-empty { color: var(--dim); font-size: clamp(14px, 1.5vw, 20px); }
.qr-entry { display: flex; flex-direction: column; align-items: center; gap: 7px; margin-top: 10px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 12px; background: color-mix(in srgb, var(--panel-2) 85%, transparent); color: var(--text-2); }
.qr-entry:hover { border-color: var(--focus); color: var(--text); }
.qr-entry img { width: 96px; height: 96px; object-fit: contain; background: #fff; border-radius: 6px; }
</style>
