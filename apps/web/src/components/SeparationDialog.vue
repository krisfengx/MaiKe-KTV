<template>
  <teleport to="body">
    <div v-if="open" class="mask" @mousedown.self="$emit('close')">
      <div class="dlg" role="dialog" aria-modal="true" aria-label="AI 人声分离">
        <header>
          <div>
            <div class="title">AI 人声分离</div>
            <div class="sub">{{ song ? `《${song.name || song.title || ''}》${song.singer || song.artist ? ' - ' + (song.singer || song.artist) : ''}` : '' }}</div>
          </div>
          <button class="x" aria-label="关闭" @click="$emit('close')"><Icon name="close" :size="16" /></button>
        </header>
        <div class="body">
          <p class="desc">是否为这首歌用 AI 分离出高质量伴奏？分离完成后切「伴唱」会使用 AI 伴奏；暂不的话则用即时中置消除兜底。</p>
          <div class="models">
            <button :class="{ on: model === 'htdemucs' }" @click="model = 'htdemucs'">
              <b>标准（htdemucs）</b>
              <span>速度快，GPU 约 20–40 秒 / 首</span>
            </button>
            <button :class="{ on: model === 'htdemucs_ft' }" @click="model = 'htdemucs_ft'">
              <b>精细（htdemucs_ft）</b>
              <span>质量更好，约慢 4 倍</span>
            </button>
          </div>
          <label class="remember">
            <input v-model="dontAsk" type="checkbox" />
            以后不再询问，自动用 AI 分离（可在 设置 → 音频分离 中重新开启）
          </label>
          <div class="actions">
            <button class="ghost" @click="skip">暂不（即时伴唱）</button>
            <button class="primary" :disabled="busy" @click="confirm">{{ busy ? '正在启动…' : '开始 AI 分离' }}</button>
          </div>
          <p class="hint">分离在后台进行，不影响当前播放；完成前切「伴唱」会先用即时中置消除兜底，完成后自动热切到 AI 伴奏。</p>
        </div>
      </div>
    </div>
  </teleport>
</template>

<script setup>
import { ref, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  song: { type: Object, default: null },
  defaultModel: { type: String, default: 'htdemucs' },
  busy: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'confirm', 'skip'])
const model = ref('htdemucs')
const dontAsk = ref(false)

watch(() => props.open, (on) => {
  if (on) {
    model.value = props.defaultModel === 'htdemucs_ft' ? 'htdemucs_ft' : 'htdemucs'
    dontAsk.value = false
  }
})

function confirm() { emit('confirm', { model: model.value, dontAsk: dontAsk.value }) }
function skip() { emit('skip') }
</script>

<style scoped>
.mask { position: fixed; inset: 0; z-index: 320; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.58); }
.dlg { width: min(560px, calc(100vw - 40px)); overflow: hidden; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); box-shadow: 0 20px 60px rgba(0,0,0,.5); }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--line); background: var(--panel-2); }
.title { font-size: 17px; font-weight: 700; }
.sub { margin-top: 3px; font-size: 12px; color: var(--dim); }
.x { padding: 6px 8px; }
.body { padding: 18px; }
.desc { margin: 0 0 14px; color: var(--text-2); font-size: 13px; line-height: 1.7; }
.models { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.models button { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 11px; background: var(--panel-2); color: var(--text); text-align: left; cursor: pointer; }
.models button b { font-size: 13px; }
.models button span { font-size: 12px; color: var(--dim); }
.models button.on { border-color: var(--focus); background: color-mix(in srgb, var(--focus) 12%, var(--panel-2)); }
.models button.on b { color: var(--focus); }
.remember { display: flex; align-items: center; gap: 8px; margin-top: 14px; color: var(--dim); font-size: 12px; cursor: pointer; }
.remember input { width: auto; }
.actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
.actions button { padding: 8px 16px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); cursor: pointer; }
.actions button.primary { border-color: var(--focus); background: var(--focus-fill); color: var(--on-focus); font-weight: 600; }
.actions button:disabled { opacity: .6; cursor: default; }
.hint { margin: 12px 0 0; color: var(--dim); font-size: 12px; line-height: 1.7; }
@media (max-width: 520px) { .models { grid-template-columns: 1fr; } }
</style>
