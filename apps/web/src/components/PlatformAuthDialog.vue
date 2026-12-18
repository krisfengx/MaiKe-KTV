<template>
  <teleport to="body">
    <div v-if="open" class="mask" @mousedown.self="$emit('close')">
      <div class="dlg" role="dialog" aria-modal="true" aria-label="平台账号">
        <header>
          <div>
            <div class="title">平台账号</div>
            <div class="sub">扫码登录或导入 Cookie，凭证只保存在本机</div>
          </div>
          <button class="x" aria-label="关闭" @click="$emit('close')"><Icon name="close" :size="16" /></button>
        </header>

        <div class="body">
          <aside class="platforms">
            <button
              v-for="p in platforms"
              :key="p.id"
              :class="{ active: selected === p.id }"
              @click="selected = p.id"
            >
              <span class="dot" :class="{ on: status[p.id]?.loggedIn }"></span>
              <span class="pname">{{ p.label }}</span>
              <span class="pstate">{{ status[p.id]?.loggedIn ? '已登录' : '未登录' }}</span>
            </button>
          </aside>

          <section class="detail">
            <div class="head">
              <h3>{{ current?.label || '平台' }}</h3>
              <span class="state" :class="{ on: status[selected]?.loggedIn }">
                {{ status[selected]?.loggedIn ? '已登录' : '未登录' }}
              </span>
            </div>
            <p class="hint">登录后可以搜索并播放该平台曲目；未登录仍可浏览热门榜和搜索结果。</p>
            <p v-if="selected === 'kuwo' && status.kuwo?.loggedIn" class="vip-line">
              酷我会员：{{ vipText }}
              <button class="vip-refresh" :disabled="busy" @click="refreshVip">刷新</button>
            </p>

            <div v-if="selected === 'bilibili'" class="bili-settings">
              <label class="cookie-label">默认清晰度（B站）</label>
              <div class="seg bili-seg">
                <button v-for="q in biliQualityOptions" :key="q.value" :class="{ on: biliQuality === q.value }"
                  :title="q.title" @click="setBiliQuality(q.value)">{{ q.label }}</button>
              </div>
              <label class="check-line">
                <input type="checkbox" :checked="biliHires" @change="setBiliHires($event.target.checked)" />
                Hi-Res 音质（需大会员）
              </label>
              <p class="hint small">自动=请求 B站最高档并按账号权限回落；未登录或非大会员时会降到可用档位。</p>
            </div>

            <div class="actions">
              <button class="primary" :disabled="busy" @click="openLogin">扫码登录</button>
              <button :disabled="busy || !status[selected]?.loggedIn" @click="logout">退出登录</button>
            </div>

            <label class="cookie-label">Cookie 导入</label>
            <textarea v-model="cookieText" rows="4" placeholder="粘贴该平台浏览器 Cookie，例如 token=...; userid=..."></textarea>
            <button class="import" :disabled="busy || !cookieText.trim()" @click="importCookie">保存 Cookie</button>

            <div class="transfer">
              <div class="transfer-title">凭证备份 / 迁移</div>
              <div class="transfer-actions">
                <button :disabled="busy || !status[selected]?.loggedIn" @click="exportAccounts(selected)">导出当前平台</button>
                <button :disabled="busy" @click="exportAccounts('')">导出全部账号</button>
                <button :disabled="busy" @click="importAccountsFile">导入账号文件</button>
              </div>
              <p class="hint small" title="导出为 JSON 文件（包含明文 Cookie，请妥善保管、不要分享）；导入后会按平台自动加密保存到本机。">导出为 JSON 文件（包含明文 Cookie，请妥善保管、不要分享）；导入后会按平台自动加密保存到本机。</p>
            </div>

            <p v-if="message" class="message" :class="{ error: messageError }">{{ message }}</p>
          </section>
        </div>

        <footer>
          <span class="saved">{{ savedText }}</span>
          <button @click="$emit('close')">关闭</button>
        </footer>
      </div>
    </div>
  </teleport>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  initialPlatform: { type: String, default: 'qq' },
})
const emit = defineEmits(['close', 'changed'])

const bridge = window.ktv || {}
const platforms = ref([])
const status = ref({})
const selected = ref('qq')
const cookieText = ref('')
const busy = ref(false)
const message = ref('')
const messageError = ref(false)
const kuwoVip = ref(null)
const biliQuality = ref('1080')
const biliHires = ref(true)
const savedText = ref('')
const biliQualityOptions = [
  { value: 'auto', label: '自动', title: '向 B站请求最高档，按账号权限自动回落' },
  { value: '2160', label: '4K', title: 'qn=120，需大会员' },
  { value: '1080h', label: '1080P+', title: 'qn=127，高码率，需大会员' },
  { value: '1080', label: '1080P', title: 'qn=116，需登录' },
  { value: '720', label: '720P', title: 'qn=64' },
  { value: '480', label: '480P', title: 'qn=32' },
]
const vipText = computed(() => {
  const v = kuwoVip.value
  if (!v) return '未确认'
  if (v.vip === true) return '已开通（会员曲可播完整版）'
  if (v.loggedIn === false) return '未登录'
  if (v.ok === false) return `未确认（${v.error || '接口不可用'}）· 不影响已登录，会员曲播放时再核对`
  return '未开通（会员曲只能试听，播放前会提示）'
})
let timer = null
let msgTimer = null
let savedTimer = null

function showSaved(text = '已保存') {
  savedText.value = text
  clearTimeout(savedTimer)
  savedTimer = setTimeout(() => { savedText.value = '' }, 1500)
}

function showMessage(text, error = false) {
  message.value = text
  messageError.value = error
  clearTimeout(msgTimer)
  msgTimer = setTimeout(() => {
    message.value = ''
    messageError.value = false
  }, 2200)
}

async function refreshVip() {
  try { kuwoVip.value = await bridge.kuwo?.vipStatus?.() || null } catch { kuwoVip.value = null }
}

const current = computed(() => platforms.value.find((p) => p.id === selected.value) || { id: selected.value, label: selected.value })

async function loadBiliSettings() {
  try {
    const s = await bridge.settings?.get?.()
    if (!s) return
    biliQuality.value = s.biliQuality || '1080'
    biliHires.value = s.biliHires !== false
  } catch { /* 忽略 */ }
}
async function setBiliQuality(value) {
  biliQuality.value = value
  try {
    await bridge.settings?.update?.({ biliQuality: value })
    showSaved('已保存')
    emit('changed')
  } catch (e) {
    showMessage('清晰度保存失败：' + e.message, true)
  }
}
async function setBiliHires(value) {
  biliHires.value = value
  try {
    await bridge.settings?.update?.({ biliHires: value })
    showSaved('已保存')
    emit('changed')
  } catch (e) {
    showMessage('Hi-Res 保存失败：' + e.message, true)
  }
}

async function refresh() {
  if (!bridge.online?.sources || !bridge.auth?.status) return
  try {
    platforms.value = (await bridge.online.sources()).filter((p) => p.needsAuth || p.auth)
    status.value = await bridge.auth.status()
    await loadBiliSettings()
    const ids = platforms.value.map((p) => p.id)
    if (!ids.includes(selected.value)) selected.value = ids.includes(props.initialPlatform) ? props.initialPlatform : (ids[0] || 'qq')
    if (selected.value === 'kuwo' && status.value.kuwo?.loggedIn) await refreshVip()
  } catch { /* 忽略 */ }
}

async function openLogin() {
  busy.value = true; message.value = ''
  try {
    const r = await bridge.auth.openLogin(selected.value)
    if (r?.ok) {
      messageError.value = false
      message.value = r.alreadyOpen ? '登录窗口已经打开' : '登录成功，凭证已保存'
      await refresh(); emit('changed')
    } else {
      messageError.value = true
      message.value = r?.error || '登录窗口未能完成登录'
    }
  } catch (e) {
    messageError.value = true; message.value = e.message
  } finally { busy.value = false }
}

async function importCookie() {
  busy.value = true; message.value = ''
  try {
    const r = await bridge.auth.importCookie(selected.value, cookieText.value)
    if (r?.ok) {
      cookieText.value = ''
      messageError.value = false
      message.value = 'Cookie 已加密保存'
      await refresh(); emit('changed')
    } else {
      messageError.value = true
      message.value = r?.error || 'Cookie 保存失败'
    }
  } catch (e) {
    messageError.value = true; message.value = e.message
  } finally { busy.value = false }
}

async function logout() {
  busy.value = true; message.value = ''
  try {
    await bridge.auth.logout(selected.value)
    messageError.value = false
    message.value = '已退出该平台'
    await refresh(); emit('changed')
  } catch (e) {
    messageError.value = true; message.value = e.message
  } finally { busy.value = false }
}

async function exportAccounts(platform) {
  busy.value = true; message.value = ''
  try {
    const r = await bridge.auth?.exportAccounts?.(platform || '')
    if (r?.ok) {
      messageError.value = false
      const names = (r.platforms || []).join('、')
      message.value = `已导出 ${r.count} 个平台凭证（${names}）：${r.path}`
    } else if (r?.canceled) {
      /* 用户取消保存 */
    } else {
      messageError.value = true
      message.value = r?.error || '导出失败'
    }
  } catch (e) {
    messageError.value = true; message.value = e.message
  } finally { busy.value = false }
}

async function importAccountsFile() {
  busy.value = true; message.value = ''
  try {
    const r = await bridge.auth?.importAccountsFile?.()
    if (r?.ok) {
      messageError.value = false
      message.value = `已导入 ${r.imported.length} 个平台凭证（${r.imported.join('、')}）`
        + (r.failed?.length ? `；失败：${r.failed.join('；')}` : '')
      await refresh(); emit('changed')
    } else if (r?.canceled) {
      /* 用户取消选择 */
    } else {
      messageError.value = true
      message.value = r?.error || '导入失败'
    }
  } catch (e) {
    messageError.value = true; message.value = e.message
  } finally { busy.value = false }
}

watch(() => props.open, (open) => {
  if (open) {
    selected.value = props.initialPlatform || 'qq'
    cookieText.value = ''
    message.value = ''
    refresh()
    clearInterval(timer)
    timer = setInterval(refresh, 1500)
  } else {
    clearInterval(timer)
    timer = null
  }
}, { immediate: true })

onBeforeUnmount(() => {
  clearInterval(timer)
  clearTimeout(msgTimer)
  clearTimeout(savedTimer)
})
</script>

<style scoped>
.mask { position: fixed; inset: 0; z-index: 320; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.58); }
.dlg { width: min(760px, calc(100vw - 40px)); max-height: min(620px, calc(100vh - 40px)); overflow: hidden; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); box-shadow: 0 20px 60px rgba(0,0,0,.5); }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--line); background: var(--panel-2); }
.title { font-size: 17px; font-weight: 700; }
.sub { margin-top: 3px; font-size: 12px; color: var(--dim); }
.x { padding: 6px 8px; }
.body { display: grid; grid-template-columns: 210px minmax(0, 1fr); min-height: 360px; }
.platforms { padding: 10px; border-right: 1px solid var(--line); background: color-mix(in srgb, var(--panel-2) 65%, transparent); }
.platforms button { width: 100%; display: grid; grid-template-columns: 10px 1fr auto; align-items: center; gap: 8px; padding: 10px 9px; margin-bottom: 4px; border: 1px solid transparent; border-radius: 9px; background: transparent; text-align: left; }
.platforms button:hover { background: var(--row-hover); }
.platforms button.active { border-color: var(--focus); background: var(--row-active); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dim-2); }
.dot.on { background: #35c46a; box-shadow: 0 0 8px rgba(53,196,106,.65); }
.pname { font-size: 14px; }
.pstate { font-size: 11px; color: var(--dim); }
.detail { padding: 18px; min-width: 0; }
.head { display: flex; align-items: center; justify-content: space-between; }
.head h3 { margin: 0; font-size: 18px; }
.state { font-size: 12px; color: var(--dim); }
.state.on { color: #35c46a; }
.hint { margin: 10px 0 16px; color: var(--dim); font-size: 12px; line-height: 1.7; }
.actions { display: flex; gap: 8px; margin-bottom: 18px; }
.primary { border-color: var(--focus); background: var(--focus-fill); color: var(--on-focus); }
.cookie-label { display: block; margin-bottom: 6px; color: var(--text-2); font-size: 12px; }
textarea { box-sizing: border-box; width: 100%; resize: vertical; border: 1px solid var(--line); border-radius: 9px; padding: 10px; background: var(--panel-2); color: var(--text); font: 12px/1.55 Consolas, monospace; outline: none; }
textarea:focus { border-color: var(--focus); }
.import { margin-top: 8px; }
.transfer { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); }
.transfer-title { margin-bottom: 8px; color: var(--text-2); font-size: 12px; }
.transfer-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.hint.small { margin: 8px 0 0; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.message { margin: 12px 0 0; font-size: 12px; color: #35c46a; }
.message.error { color: #ff7b72; }
footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--line); background: var(--panel-2); }
footer .saved { flex: 1; font-size: 12px; color: var(--focus); }
.vip-line { margin: -6px 0 14px; font-size: 12px; color: #ffd166; }
.vip-refresh { margin-left: 6px; padding: 2px 8px; font-size: 11px; }
.bili-settings { margin: -6px 0 14px; padding: 10px; border: 1px solid var(--line); border-radius: 10px; background: color-mix(in srgb, var(--panel-2) 60%, transparent); }
.bili-seg { display: flex; flex-wrap: wrap; gap: 5px; }
.bili-seg button { padding: 6px 9px; font-size: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--btn); color: var(--text); }
.bili-seg button.on { border-color: var(--focus); background: var(--focus-fill); color: var(--on-focus); }
.check-line { display: flex; align-items: center; gap: 7px; margin-top: 9px; font-size: 12px; color: var(--text-2); }
.check-line input { accent-color: var(--focus); }
@media (max-width: 680px) { .body { grid-template-columns: 1fr; } .platforms { display: flex; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--line); } .platforms button { min-width: 150px; } }
</style>
