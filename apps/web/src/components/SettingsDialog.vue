<template>
  <teleport to="body">
    <div v-if="open" class="mask" @mousedown.self="close" @dblclick.stop.prevent>
      <div class="dlg">
        <header>
          <span class="title">设置</span>
          <button class="x" aria-label="关闭设置" @click="close"><Icon name="close" :size="16" /></button>
        </header>

        <div class="settings-shell">
          <aside class="settings-nav">
            <label class="settings-search">
              <Icon name="search" :size="15" />
              <input v-model="settingQuery" type="search" placeholder="搜索设置…" @keydown.stop />
            </label>
            <button
              v-for="sec in visibleSettingSections"
              :key="sec.id"
              :class="{ active: activeSection === sec.id }"
              @click="activeSection = sec.id"
            >
              <Icon :name="sec.icon" :size="16" />
              <span>{{ sec.label }}</span>
            </button>
            <div v-if="!visibleSettingSections.length" class="nav-empty">没有匹配的设置</div>
          </aside>
          <div ref="bodyEl" class="body">
          <!-- 视频 -->
          <section v-show="activeSection === 'video'">
            <h3>视频</h3>
            <div class="row">
              <label>播放内核</label>
              <div class="seg">
                <button :class="{ on: s.playbackCore === 'mpv' }" @click="set('playbackCore', 'mpv')">mpv（推荐）</button>
                <button :class="{ on: s.playbackCore === 'libvlc' }" @click="set('playbackCore', 'libvlc')">libVLC</button>
              </div>
            </div>
            <p class="hint">
              <b>mpv</b> 用 ffmpeg 系解复用/解码（和安卓端同源），第三方片源自带损坏时也能满帧播放，<b>默认选它</b>；
              <b>libVLC</b> 是老内核，保留作回退。切换会重建播放器并回到原播放位置。
            </p>
            <div class="row">
              <label>解码方式</label>
              <div class="seg">
                <button :class="{ on: s.videoDecoder === 'auto' }" @click="set('videoDecoder', 'auto')">自动</button>
                <button :class="{ on: s.videoDecoder === 'hardware' }" @click="set('videoDecoder', 'hardware')">硬解</button>
                <button :class="{ on: s.videoDecoder === 'software' }" @click="set('videoDecoder', 'software')">软解</button>
              </div>
            </div>
            <p class="hint">
              硬解省 CPU，但部分老显卡/驱动会花屏或卡顿——<b>画面异常时改成软解</b>。
              切换会重建播放器并自动回到原来的播放位置。
            </p>

            <div class="row">
              <label>网络缓冲</label>
              <input type="range" min="500" max="10000" step="500" :value="s.networkCachingMs"
                @change="set('networkCachingMs', Number($event.target.value))" />
              <span class="val">{{ (s.networkCachingMs / 1000).toFixed(1) }} 秒</span>
            </div>
            <p class="hint">网络不稳导致卡顿时调大；调大后起播会稍慢。</p>

            <div class="row">
              <label>优先高码率</label>
              <div class="seg">
                <button :class="{ on: !s.preferHighBitrate }" @click="set('preferHighBitrate', false)">关闭</button>
                <button :class="{ on: s.preferHighBitrate }" @click="set('preferHighBitrate', true)">开启</button>
              </div>
            </div>
            <p class="hint">
              开启后优先选择 ≥320kbps 或无损伤源：QQ 优先 320k MP3，网易云取「极高」，酷我请求 320k；
              会先跨平台寻找高码率原唱；如果所有平台都只有更低码率的原唱，则自动使用其中最佳可用音源继续播放，不会拦截。
              B站 Hi-Res 无损是独立开关，需在「平台账号」中勾选后才会尝试；未勾选时按 B站实际返回的 AAC 音轨播放。
              实际音质/码率会显示在播放栏的来源悬停提示里。
            </p>

            <div class="row">
              <label>MV 清晰度</label>
              <div class="seg">
                <button :class="{ on: s.onlineMvQuality === 'auto' }" @click="set('onlineMvQuality', 'auto')">自动</button>
                <button :class="{ on: s.onlineMvQuality === '1080' }" @click="set('onlineMvQuality', '1080')">1080P</button>
                <button :class="{ on: s.onlineMvQuality === '720' }" @click="set('onlineMvQuality', '720')">720P</button>
                <button :class="{ on: s.onlineMvQuality === '480' }" @click="set('onlineMvQuality', '480')">480P</button>
              </div>
            </div>
            <p class="hint small" title="只对各大平台的 MV 模式生效，音频/搜歌模式不受影响；自动=请求源站最高可用档，指定档位没有时选最接近的一档。B站 4K / 1080P+ / Hi-Res 在「平台账号 → 哔哩哔哩」里单独设置。">只对各大平台的 MV 模式生效，音频/搜歌模式不受影响；自动=请求源站最高可用档，指定档位没有时选最接近的一档。B站 4K / 1080P+ / Hi-Res 在「平台账号 → 哔哩哔哩」里单独设置。</p>

            <div class="row">
              <label>流畅模式</label>
              <div class="seg">
                <button :class="{ on: s.smoothPlayback === false }" @click="set('smoothPlayback', false)">关（推荐）</button>
                <button :class="{ on: s.smoothPlayback !== false }" @click="set('smoothPlayback', true)">开</button>
              </div>
            </div>
            <p class="hint">
              显示器刷新率常常不是片源帧率的整数倍（例如 <b>75Hz 显示器 + 30fps 的 MV</b>），
              每帧停留的刷新次数会变成 3:2:3:2 的锯齿，肉眼就是<b>一卡一卡的顿挫</b>。
              打开后由播放器按显示节奏补帧。<b>默认关</b> —— 它要求显示器刷新率能被准确测出来，
              测不准（虚拟显示器/DWM 时钟不稳）时反而会持续顿挫和音画漂移。
            </p>
          </section>

          <!-- 播放 -->
          <section v-show="activeSection === 'playback'">
            <h3>播放</h3>
            <div class="row">
              <label>默认原伴唱</label>
              <div class="seg">
                <button :class="{ on: s.defaultVocalMode === 'original' }" @click="set('defaultVocalMode', 'original')">原唱</button>
                <button :class="{ on: s.defaultVocalMode === 'accompaniment' }" @click="set('defaultVocalMode', 'accompaniment')">伴唱</button>
              </div>
            </div>

            <h3>歌词调色</h3>
            <div class="row">
              <label>当前行颜色</label>
              <div class="seg colors">
                <button v-for="c in LYRIC_PRESETS" :key="c.color" class="swatch"
                  :class="{ on: String(s.lyricColor || '').toLowerCase() === c.color }"
                  :style="{ background: c.color }" :title="c.name"
                  @click="set('lyricColor', c.color)"></button>
                <input type="color" :value="s.lyricColor || '#27cca4'" title="调色板：自定义当前行颜色"
                  @change="set('lyricColor', $event.target.value)" />
              </div>
            </div>
            <div class="row">
              <label>下一行颜色</label>
              <div class="seg colors">
                <button v-for="c in LYRIC_PRESETS" :key="c.color" class="swatch"
                  :class="{ on: String(s.lyricNextColor || '').toLowerCase() === c.color }"
                  :style="{ background: c.color }" :title="c.name"
                  @click="set('lyricNextColor', c.color)"></button>
                <input type="color" :value="s.lyricNextColor || '#96acce'" title="调色板：自定义下一行颜色"
                  @change="set('lyricNextColor', $event.target.value)" />
              </div>
            </div>
            <p class="hint">七种预设色 + 调色板自选。同时作用于底部歌词条、音频唱片分栏和 MV 画面字幕，改完立即生效。</p>

            <div class="row">
              <label>歌词显示</label>
              <div class="seg">
                <button :class="{ on: s.lyricsOnVideo }" @click="set('lyricsOnVideo', !s.lyricsOnVideo)">画面内</button>
                <button :class="{ on: s.showLyrics }" @click="set('showLyrics', !s.showLyrics)">底部条</button>
                <button :class="{ on: !s.lyricsOnVideo && !s.showLyrics }"
                  @click="setBothLyricsOff">都关</button>
              </div>
            </div>
            <div class="row">
              <label>歌词模式</label>
              <div class="seg">
                <button :class="{ on: !s.lyricMode || s.lyricMode === 'auto' }" @click="set('lyricMode', 'auto')">自动（推荐）</button>
                <button :class="{ on: s.lyricMode === 'word' }" @click="set('lyricMode', 'word')">逐字</button>
                <button :class="{ on: s.lyricMode === 'line' }" @click="set('lyricMode', 'line')">逐行</button>
                <button :class="{ on: s.lyricMode === 'pitch' }" @click="choosePitchMode">音高</button>
              </div>
            </div>
            <div class="row">
              <label>音高检测</label>
              <div class="seg">
                <button :class="{ on: !!s.pitchDetect }" @click="set('pitchDetect', true)">开启</button>
                <button :class="{ on: !s.pitchDetect }" @click="set('pitchDetect', false)">关闭</button>
              </div>
            </div>
            <p class="hint">自动：有逐字用逐字，没有就退回逐行。强制逐字时若该平台没有逐字数据，仍会退回逐行。开启<b>音高检测</b>（或选「音高」模式）后，会在底部歌词条逐字显示原唱目标音名；首次需对已缓存到本地的音频做一次离线分析，没有本地音频或没有逐字歌词时不显示。</p>
            <p class="hint">
              两个是<b>独立开关</b>，可以只开一个、都开、都关。
              <b>默认只开「画面内」</b>——MV 往往自带歌词，底下再叠一条会重复。
              画面内是让播放器自己把歌词渲染进视频（视频是原生窗口，网页元素叠不上去）。
            </p>

            <h3>搜歌歌词与唱片画面</h3>
            <div class="row">
              <label>搜歌歌词字号</label>
              <div class="slider-wrap">
                <input type="range" min="0.7" max="1.6" step="0.05"
                  :value="s.lyricFontScale || 1"
                  @input="s.lyricFontScale = Number($event.target.value)"
                  @change="set('lyricFontScale', Number($event.target.value))" />
                <span class="val">{{ Math.round((s.lyricFontScale || 1) * 100) }}%</span>
              </div>
            </div>
            <div class="row">
              <label>唱片大小</label>
              <div class="slider-wrap">
                <input type="range" min="0.6" max="1.6" step="0.05"
                  :value="s.vinylScale || 1"
                  @input="s.vinylScale = Number($event.target.value)"
                  @change="set('vinylScale', Number($event.target.value))" />
                <span class="val">{{ Math.round((s.vinylScale || 1) * 100) }}%</span>
              </div>
            </div>
            <div class="row">
              <label>背景模糊</label>
              <div class="slider-wrap">
                <input type="range" min="0" max="80" step="1"
                  :value="s.audioBgBlur ?? 42"
                  @input="s.audioBgBlur = Number($event.target.value)"
                  @change="set('audioBgBlur', Number($event.target.value))" />
                <span class="val">{{ s.audioBgBlur ?? 42 }}px</span>
              </div>
            </div>
            <div class="row">
              <label>背景透明度</label>
              <div class="slider-wrap">
                <input type="range" min="20" max="100" step="1"
                  :value="Math.round((s.audioBgOpacity ?? 1) * 100)"
                  @input="s.audioBgOpacity = Number($event.target.value) / 100"
                  @change="set('audioBgOpacity', Number($event.target.value) / 100)" />
                <span class="val">{{ Math.round((s.audioBgOpacity ?? 1) * 100) }}%</span>
              </div>
            </div>
            <p class="hint">仅影响搜歌/音频播放（非 MV）的唱片分栏：字号、唱片封面大小、封面毛玻璃模糊度和背景透明度，拖动即时生效。</p>

            <h3>歌词时间校准</h3>
            <div class="row">
              <label>歌词偏移</label>
              <div class="seg">
                <button :class="{ on: offsetScope === 'global' }" @click="setOffsetScope('global')">全局</button>
                <button :class="{ on: offsetScope === 'song' }" :disabled="!currentSongId" @click="setOffsetScope('song')">仅本首</button>
              </div>
              <input type="range" min="-10000" max="10000" step="100" :value="currentLyricOffset"
                @change="setLyricOffset(Number($event.target.value))" />
              <span class="val">{{ currentLyricOffset > 0 ? '+' : '' }}{{ (currentLyricOffset / 1000).toFixed(1) }} 秒</span>
              <button v-if="offsetScope === 'song' && currentSongId" @click="clearSongOffset">清除本首</button>
            </div>
            <p class="hint">
              对 <b>MV 和音频歌词都生效</b>：同时作用于画面内歌词、底部歌词条和 ASS 字幕。
              同一首歌在不同平台兜底后版本可能不同，偏移要单独调。「仅本首」按当前歌曲记住偏移，不影响其他歌；「全局」作为默认值。
              正在播放标题旁会显示兜底音源与搜索条目的<b>时长差</b>；仅当音源明显更长且不是现场版时会自动延后歌词，其余情况只提示、不猜方向。手动设置优先级更高；点「清除本首」可恢复自动值。
            </p>

            <h3>MV 画面歌词</h3>
            <div class="row">
              <label>MV 歌词字号</label>
              <div class="slider-wrap">
                <input type="range" min="0.6" max="2" step="0.05"
                  :value="s.mvLyricFontScale || 1"
                  @input="s.mvLyricFontScale = Number($event.target.value)"
                  @change="set('mvLyricFontScale', Number($event.target.value))" />
                <span class="val">{{ Math.round((s.mvLyricFontScale || 1) * 100) }}%</span>
              </div>
            </div>
            <div class="row">
              <label>画面位置</label>
              <div class="seg">
                <button :class="{ on: s.lyricsPos === 'bottom' }" @click="set('lyricsPos', 'bottom')">画面底部</button>
                <button :class="{ on: s.lyricsPos === 'center' }" @click="set('lyricsPos', 'center')">屏幕正中</button>
              </div>
            </div>
            <div class="row">
              <label>滚动特效</label>
              <div class="seg">
                <button :class="{ on: s.lyricsScroll !== false }" @click="set('lyricsScroll', true)">开</button>
                <button :class="{ on: s.lyricsScroll === false }" @click="set('lyricsScroll', false)">关</button>
              </div>
            </div>
            <div class="mv-layout-editor">
              <div class="mv-layout-head">
                <span class="mv-layout-title">行布局</span>
                <span class="mv-layout-tip">第 1 行是当前唱的行，其余行依次显示后续歌词</span>
              </div>
              <div class="mv-layout-body">
                <div class="mv-layout-preview"
                  :style="{ '--lyric-color': s.lyricColor || '#27cca4', '--lyric-next': s.lyricNextColor || '#96acce' }">
                  <div v-for="(row, i) in mvRows" :key="i" class="mv-preview-row"
                    :style="mvPreviewStyle(row, i)">
                    {{ i === 0 ? '当前歌词正在唱' : (i === 1 ? '下一句歌词预览' : '后续歌词 ' + (i + 1)) }}
                  </div>
                </div>
                <div class="mv-layout-rows">
                  <div v-for="(row, i) in mvRows" :key="i" class="mv-layout-row">
                    <span class="mv-row-label">{{ i === 0 ? '当前行' : '第 ' + (i + 1) + ' 行' }}</span>
                    <div class="seg mv-align">
                      <button :class="{ on: row.align === 'left' }" @click="setMvRow(i, { align: 'left' })" title="左对齐">左</button>
                      <button :class="{ on: row.align === 'center' }" @click="setMvRow(i, { align: 'center' })" title="居中">中</button>
                      <button :class="{ on: row.align === 'right' }" @click="setMvRow(i, { align: 'right' })" title="右对齐">右</button>
                    </div>
                    <label class="mv-off">X<input type="number" step="10" :value="mvOffsetValue(i, 'x', row.x)"
                      title="可直接键盘输入，回车或失焦生效"
                      @focus="$event.target.select()"
                      @input="onMvOffsetInput(i, 'x', $event.target.value)"
                      @change="onMvOffsetChange(i, 'x', $event)"
                      @keydown.enter.prevent="commitMvOffset(i, 'x', $event)" /><span>px</span></label>
                    <label class="mv-off">Y<input type="number" step="10" :value="mvOffsetValue(i, 'y', row.y)"
                      title="可直接键盘输入，回车或失焦生效"
                      @focus="$event.target.select()"
                      @input="onMvOffsetInput(i, 'y', $event.target.value)"
                      @change="onMvOffsetChange(i, 'y', $event)"
                      @keydown.enter.prevent="commitMvOffset(i, 'y', $event)" /><span>px</span></label>
                    <button class="mv-del" :disabled="mvRows.length <= 1" @click="removeMvRow(i)" title="删除这一行">×</button>
                  </div>
                  <button class="mv-add" :disabled="mvRows.length >= 5" @click="addMvRow">添加一行</button>
                </div>
              </div>
            </div>
            <p class="hint">
              MV 画面歌词单独设置：字号、位置、滚动和行布局只影响 MV 字幕；颜色与搜歌模式共用上面的「歌词调色」。
              每行可单独选择左/中/右对齐，并填写 X / Y 像素偏移微调位置。
            </p>
            <div class="row">
              <label>默认行布局</label>
              <span class="val wide">{{ mvLayoutDefaultText }}</span>
              <button @click="setMvLayoutAsDefault">将当前设为默认</button>
              <button @click="restoreMvLayoutDefault">恢复默认</button>
            </div>
            <p class="hint">「将当前设为默认」会记住当前的行数、对齐和 X/Y 偏移；以后点「恢复默认」回到这套默认布局。</p>
            <div class="reset-row">
              <button class="reset-btn" @click="resetPlaybackDefaults">恢复默认</button>
              <span class="hint reset-hint">恢复播放行为页的默认原伴唱、歌词调色与画面参数</span>
            </div>
          </section>

          <!-- 主题 -->
          <section v-show="activeSection === 'theme'">
            <h3>界面主题</h3>
            <div class="row">
              <label>配色</label>
              <div class="seg themes">
                <button
                  v-for="t in THEMES"
                  :key="t.id"
                  :class="{ on: s.theme === t.id }"
                  :title="t.desc"
                  @click="set('theme', t.id)"
                >
                  <i class="sw" :style="{ background: t.bg, borderColor: t.line }">
                    <b :style="{ background: t.accent }"></b>
                  </i>{{ t.label }}
                </button>
              </div>
            </div>
            <div class="row">
              <label>显示密度</label>
              <div class="seg">
                <button :class="{ on: s.uiDensity === 'auto' }" @click="set('uiDensity', 'auto')">自动</button>
                <button :class="{ on: s.uiDensity === 'comfortable' }" @click="set('uiDensity', 'comfortable')">舒适</button>
                <button :class="{ on: s.uiDensity === 'tv' }" @click="set('uiDensity', 'tv')">大屏 / 遥控器</button>
              </div>
            </div>
            <p class="hint">
              六种配色：<b>暗夜</b>、<b>午夜蓝</b>、<b>暖棕</b>、<b>浅色</b>、<b>舞台霓虹</b>、<b>翡翠</b>。
              显示密度“自动”会在大窗口启用更大的行高和按钮，适合电视/触屏。
            </p>
          </section>

          <!-- 播放诊断：用户说"卡/马赛克"时，先看这里就能分清是哪一种 -->
          <section v-show="activeSection === 'diagnostics'">
            <h3>播放诊断</h3>
            <div class="row">
              <label>正在播</label>
              <span class="val wide path-text" :title="diag.path">{{ diag.name }}</span>
            </div>
            <div class="row">
              <label>片源类型</label>
              <span class="val wide">{{ diag.source }}</span>
            </div>
            <div class="row">
              <label>画面</label>
              <span class="val wide">{{ diag.video }}</span>
            </div>
            <p class="hint">
              在线 MV 说"马赛克"时先看这两行：
              <b>画面只有 480p</b> → 这首歌本身最高就只有标清，放大后就是糊/块状，换哪套源都一样；
              <b>片源类型是「本地文件 / Muse 曲库」</b> → 播的其实是 Muse 曲库那份带损坏包的片源
              （在「在线源」模式下从<b>已点 / 已唱 / 收藏</b>里点歌就会这样），不是在线源的问题。
              <b>丢帧</b>一直涨才是真的卡；解码器报错会让画面出现马赛克块。
            </p>
          </section>
          <!-- 数据源：两套环境二选一 -->
          <section v-show="activeSection === 'source'">
            <h3>数据源（二选一）</h3>
            <div class="row">
              <label>用哪套源</label>
              <div class="seg">
                <button :class="{ on: s.sourceMode !== 'online' }" @click="set('sourceMode', 'maidong')">Muse 曲库</button>
                <button :class="{ on: s.sourceMode === 'online' }" @click="set('sourceMode', 'online')">在线源</button>
              </div>
            </div>
            <p class="hint">
              <b>Muse 曲库</b>：连接 Muse 曲库服务自动同步（无需账号或令牌：获取同步信息 → 下载整库压缩包 → 校验 MD5 → 解压替换），
              歌手/语种分类齐全，但 MV 片源本身带周期性损坏包，视频可能卡（同一首换在线源就顺）。<b>在线源</b>：直接搜网易云/酷我，视频流畅，冷门歌可能搜不到。<br />
              两个模式<b>互斥</b>：右侧页签会整块换掉，切到哪个就只有哪个的搜索入口，不会混着点。
            </p>
            <div class="row">
              <label>平台账号</label>
              <span class="val wide">网易云 / QQ音乐 / 酷狗 / 咪咕，扫码登录或导入 Cookie</span>
              <button @click="$emit('openAuth', 'netease')">管理账号</button>
            </div>
          </section>

          <!-- 数据位置 -->
          <section v-show="activeSection === 'data'">
            <h3>数据位置</h3>
            <div class="row">
              <label>应用版本</label>
              <span class="val wide">麦可KTV · 开发版</span>
            </div>
            <div class="row">
              <label>数据目录</label>
              <span class="val wide path-text" :title="appPaths.dataRoot">{{ appPaths.dataRoot || '—' }}</span>
              <button @click="openDataDir">打开</button>
            </div>
            <div class="row">
              <label>曲库目录</label>
              <span class="val wide path-text" :title="appPaths.catalogDir">{{ appPaths.catalogDir || '—' }}</span>
              <button :disabled="migrating" @click="migrateCatalog">{{ migrating ? '迁移中…' : '迁移曲库' }}</button>
            </div>
            <p class="hint">
              曲库、用户状态、取流配置都放这里。<b>默认会选非系统盘中剩余空间最大的那个</b>
              （曲库 988MB + 缓存会很快占满 C 盘）。
              也可用环境变量 <code>KTV_DATA_DIR</code> 或启动参数 <code>--data-dir=</code> 指定。
            </p>
            <div class="row">
              <label>libVLC</label>
              <span class="val wide path-text" :title="appPaths.vlcDir">{{ appPaths.vlcDir || '—' }}</span>
            </div>
          </section>

          <!-- 缓存 -->
          <section v-show="activeSection === 'cache'">
            <h3>缓存</h3>
            <div class="row">
              <label>缓存目录</label>
              <input class="path" :value="cacheDir" readonly />
              <button @click="pickDir">选择…</button>
              <button @click="openDir">打开</button>
            </div>
            <p class="hint">开启缓存时，点过的歌会自动缓存到这里，下次直接播本地文件。</p>

            <div class="row">
              <label>音频缓存</label>
              <div class="seg">
                <button :class="{ on: s.cacheAudio !== false }" @click="setCacheKind('cacheAudio', true)">缓存到本地</button>
                <button :class="{ on: s.cacheAudio === false }" @click="setCacheKind('cacheAudio', false)">仅在线播放</button>
              </div>
            </div>
            <div class="row">
              <label>视频缓存</label>
              <div class="seg">
                <button :class="{ on: s.cacheVideo !== false }" @click="setCacheKind('cacheVideo', true)">缓存到本地</button>
                <button :class="{ on: s.cacheVideo === false }" @click="setCacheKind('cacheVideo', false)">仅在线播放</button>
              </div>
            </div>
            <p class="hint">
              <b>音频</b>对应搜歌模式，<b>视频</b>对应 MV 模式，可分别设置。「缓存到本地」会保存媒体文件到上面的目录；
              「仅在线播放」不下载也不读取本地缓存。<b>两项都选「仅在线播放」时，歌词和封面也不再落盘</b>（即原「纯在线模式」，画面内 ASS 字幕不生成，仍可用底部歌词条）。
            </p>

            <div class="row">
              <label>封面缓存</label>
              <div class="seg">
                <button :class="{ on: s.cacheCoverAfterPlay !== false }" @click="set('cacheCoverAfterPlay', true)">播放后缓存</button>
                <button :class="{ on: s.cacheCoverAfterPlay === false }" @click="set('cacheCoverAfterPlay', false)">不缓存</button>
              </div>
            </div>
            <p class="hint">只在歌曲真正播放后把封面图片写入本地；浏览列表/悬浮不会生成新封面文件。关闭时仍然显示远程封面，但不落盘。</p>

            <div class="row">
              <label>跨平台兜底</label>
              <div class="seg">
                <button :class="{ on: !s.disableFallback }" @click="set('disableFallback', false)">允许</button>
                <button :class="{ on: s.disableFallback }" @click="set('disableFallback', true)">禁用</button>
              </div>
            </div>
            <p class="hint">
              禁用后严格使用你选的平台：QQ 版权/VIP 拿不到音源就直接报错，不会自动换成酷我等平台的可播版本。
              MV 也不会换成其他平台的同名视频。
            </p>

            <div class="row">
              <label>默认方式</label>
              <span class="val wide">
                音频：{{ cacheDefaults.audio ? '缓存到本地' : '仅在线播放' }} · 视频：{{ cacheDefaults.video ? '缓存到本地' : '仅在线播放' }}
              </span>
              <button @click="setCacheAsDefault">将当前设为默认</button>
              <button @click="restoreCacheDefaults">恢复默认</button>
            </div>
            <p class="hint">「将当前设为默认」会记住你现在的音频/视频缓存选择；以后点「恢复默认」就回到这套默认方式。</p>

            <div class="row">
              <label>队列预下载</label>
              <div class="seg">
                <button :class="{ on: s.prefetchDepth === 0 }" @click="set('prefetchDepth', 0)">关闭</button>
                <button :class="{ on: s.prefetchDepth === 1 }" @click="set('prefetchDepth', 1)">下一首</button>
                <button :class="{ on: s.prefetchDepth === 3 }" @click="set('prefetchDepth', 3)">接下来 3 首</button>
                <button :class="{ on: s.prefetchDepth === 5 }" @click="set('prefetchDepth', 5)">接下来 5 首</button>
                <button :class="{ on: Number(s.prefetchDepth) < 0 }" @click="set('prefetchDepth', -1)">不限制</button>
              </div>
            </div>
            <p class="hint">
              <b>点歌后立刻把接下来要唱的几首缓存到本地</b>，轮到它们时直接读本地文件，不会再"边下边播"。
              「接下来 N 首」按等待队列最前面的 N 首计算（已缓存的也占名额），不会继续缓存后面的歌；
              选「不限制」会缓存所有等待曲目。关掉的话就只缓存正在播的那首（更省带宽，但下一首起播可能受网络影响）。
              与下面的「起播方式」无关：选「立刻播」时队列预下载仍会后台进行。
            </p>

            <div class="row">
              <label>下载限速</label>
              <input type="range" min="0" max="8192" step="128" :value="Math.round(s.cacheMaxBytesPerSecond / 1024)"
                @change="set('cacheMaxBytesPerSecond', Number($event.target.value) * 1024)" />
              <span class="val">{{ s.cacheMaxBytesPerSecond ? Math.round(s.cacheMaxBytesPerSecond / 1024) + ' KB/s' : '不限速' }}</span>
            </div>
            <p class="hint">后台缓存抢带宽会让正在播的歌卡顿，默认限到 512 KB/s。</p>
            <div class="row">
              <label>缓存时机</label>
              <div class="seg">
                <button :class="{ on: !s.cacheOnlyWhenIdle }" @click="set('cacheOnlyWhenIdle', false)">播放时也缓存</button>
                <button :class="{ on: s.cacheOnlyWhenIdle }" @click="set('cacheOnlyWhenIdle', true)">仅空闲时</button>
              </div>
            </div>
            <p class="hint"><b>播放时卡顿的话选「仅空闲时」</b>——完全不和播放抢带宽。</p>

            <div class="row">
              <label>缓存文件</label>
              <button @click="toggleCacheList">{{ cacheOpen ? '收起' : '查看' }}（{{ cacheStats.count }} 首 · {{ fmtSize(cacheStats.bytes) }}）</button>
              <button @click="refreshCacheList" :disabled="!cacheOpen">刷新</button>
            </div>
            <div v-if="cacheOpen" class="cache-list">
              <div v-if="!cacheFiles.length" class="hint" style="margin-left:0">还没有缓存文件</div>
              <div v-for="f in cacheFiles" :key="f.filename" class="cache-row">
                <span class="cname" :title="f.filename">{{ f.filename }}</span>
                <span v-if="f.bitrate" class="cbitrate" :title="`平均码率约 ${f.bitrate} kbps`">{{ f.bitrate }} kbps</span>
                <span class="csize">{{ fmtSize(f.bytes) }}</span>
                <span class="ctime">{{ fmtDate(f.mtime) }}</span>
                <span v-if="f.playing" class="cplay">播放中</span>
                <button :disabled="f.playing" @click="removeCacheFile(f)">删除</button>
              </div>
            </div>

            <div class="row">
              <label>片源修复</label>
              <div class="seg">
                <button :class="{ on: s.repairMode === 'remux' }" @click="set('repairMode', 'remux')">只修卡顿</button>
                <button :class="{ on: s.repairMode === 'transcode' }" @click="set('repairMode', 'transcode')">连马赛克一起</button>
                <button :class="{ on: s.repairMode === 'off' }" @click="set('repairMode', 'off')">不修</button>
              </div>
            </div>
            <p class="hint">
              maidong 的片源带损坏包（实测一首里有 70 处），会造成<b>卡顿</b>和<b>马赛克</b>两个问题。
              <b>只修卡顿</b>：重建时间戳，约 3 秒，无损。<b>连马赛克一起</b>：重编码视频，约 9 秒，画质损失极小。
            </p>

            <div class="row">
              <label>起播方式</label>
              <div class="seg">
                <button :class="{ on: !s.cacheBeforePlay }" @click="set('cacheBeforePlay', false)">立刻播（起播快）</button>
                <button :class="{ on: s.cacheBeforePlay }" @click="set('cacheBeforePlay', true)">先缓存再播（首次就顺）</button>
              </div>
            </div>
            <p class="hint">
              <b>立刻播</b>：马上出声，但首次播放仍是未修复的在线流，会卡、可能有马赛克。
              <b>先缓存再播</b>：点歌后先下载并修复完再开始，起播要等几秒到十几秒，但第一次唱就是顺的。
            </p>

            <div class="row">
              <label>容量上限</label>
              <input type="range" min="1" max="100" step="1" :value="Math.round(s.cacheMaxBytes / 1024 / 1024 / 1024)"
                @change="set('cacheMaxBytes', Number($event.target.value) * 1024 * 1024 * 1024)" />
              <span class="val">{{ Math.round(s.cacheMaxBytes / 1024 / 1024 / 1024) }} GB</span>
            </div>

            <div class="row">
              <label>当前占用</label>
              <span class="val wide">{{ cacheInfo }}</span>
              <button class="danger" @click="clearCache">清空缓存</button>
            </div>
          </section>

          <!-- 手机点歌 -->
          <section v-show="activeSection === 'lan'">
            <h3>手机点歌</h3>
            <div class="row">
              <label>局域网服务</label>
              <div class="seg">
                <button :class="{ on: s.lanEnabled }" @click="set('lanEnabled', true)">开启</button>
                <button :class="{ on: !s.lanEnabled }" @click="set('lanEnabled', false)">关闭</button>
              </div>
              <span class="val">{{ lan.running ? '运行中' : (s.lanEnabled ? '未启动' : '已关闭') }}</span>
              <button @click="$emit('openLan')">大屏二维码</button>
            </div>
            <div class="row">
              <label>端口</label>
              <input class="num" type="number" min="1024" max="65535" :value="s.lanPort"
                @change="set('lanPort', Number($event.target.value))" />
              <span class="val">被占用时会自动往后试</span>
            </div>
            <template v-if="lan.running">
              <div class="row">
                <label>手机打开</label>
                <span class="val wide mono">{{ lan.url }}</span>
                <button @click="copyLanUrl">复制链接</button>
              </div>
              <div class="qr">
                <img :src="qrUrl" alt="点歌页二维码" @error="qrFailed = true" v-if="!qrFailed && qrUrl" />
                <div class="hint" v-else>二维码不可用，请手动输入上面的网址</div>
              </div>
              <p class="hint">
                手机连<b>同一个 Wi-Fi</b>，扫码或输入上面的网址即可点歌。
                <span v-if="lan.addresses && lan.addresses.length > 1">
                  （本机有多个网卡，其他可用地址：{{ lan.addresses.slice(1).join('、') }}）
                </span>
              </p>
            </template>
            <p class="hint warn-hint" v-if="s.lanEnabled">
              ⚠️ <b>首次开启时 Windows 会弹防火墙询问</b>，请选「允许」（至少勾上"专用网络"）。
              如果点了取消，手机就连不上——可到「Windows 防火墙 → 允许应用通过防火墙」里补上。
            </p>
            <p class="hint" v-else-if="lan.error">启动失败：{{ lan.error }}</p>
            <p class="hint" v-else>
              开启后手机连同一个 Wi-Fi 就能扫码点歌，走的是和主机界面<b>完全相同</b>的排队/缓存/播放链路。
              局域网内无鉴权，不需要时请关掉。
            </p>
          </section>

          <!-- 曲库 -->
          <section v-show="activeSection === 'catalog'">
            <h3>曲库</h3>
            <div class="row">
              <label>版本</label>
              <span class="val wide">本地 {{ update.localVersion || syncInfo.localVersion || '未安装' }}　远端 {{ update.remoteVersion || '—' }}</span>
              <button @click="checkUpdate" :disabled="checking">{{ checking ? '检查中…' : '检查更新' }}</button>
            </div>
            <div class="row">
              <label>同步方式</label>
              <div class="seg">
                <button :class="{ on: isMuseSource }" @click="useMuseSource">Muse 官方同步</button>
                <button :class="{ on: !isMuseSource }" @click="useCustomSource">自定义来源</button>
              </div>
            </div>
            <template v-if="isMuseSource">
              <p class="hint">
                默认使用 <b>Muse 官方曲库同步</b>：无需账号或令牌，程序自动连接曲库服务 → 获取同步信息 → 下载整库压缩包 → 校验 MD5 → 解压并替换本地曲库。
                启动时若本地曲库可用且距上次同步已满 <b>{{ syncInfo.ttlDays || 30 }} 天</b>，会自动检查并同步；也可以点“检查更新”手动检查。
              </p>
              <div class="row">
                <label>同步状态</label>
                <span class="val wide">{{ syncInfo.syncStatus || '未同步' }}（{{ syncInfo.ttlDays || 30 }} 天同步时效）</span>
              </div>
            </template>
            <template v-else>
              <div class="row">
                <label>曲库来源</label>
                <input class="path" v-model="catalogSource" placeholder="http(s) 清单地址，或本地目录" @change="saveCatalogSource" />
                <button @click="pickCatalogDir">选目录</button>
              </div>
              <div class="row">
                <label>手动下载</label>
                <button @click="openCatalogMirror">打开 GitHub 镜像目录</button>
              </div>
              <p class="hint">
                可以点“打开 GitHub 镜像目录”，手动下载 <code>manifest.json</code> 和 <code>muse.db.gz.000</code>–<code>009</code>，
                全部放进同一个本地目录后点“选目录”；程序只读取该目录的清单和分片，不联网、不需要令牌。
              </p>
              <div class="row" v-if="/^https?:/i.test(catalogSource)">
                <label>访问令牌</label>
                <input class="path" v-model="catalogToken" placeholder="仅 Gitee 等需要登录的来源填写；GitHub 镜像留空" @change="saveCatalogSource" />
              </div>
              <p class="hint">
                <b>Gitee 对大文件 raw 下载要求登录</b>（会返回 403 <code>large file require login</code>），
                如改用 Gitee 源需要填访问令牌；令牌只会发给当前填写的曲库源，不要给不可信地址。
                也可以直接使用上面的本地目录方式。
              </p>
            </template>

            <p class="hint">
              <template v-if="isMuseSource">曲库压缩包约 430MB，解压后约 1GB，校验通过后才替换原库；<b>更新完成后需重启应用</b>。</template>
              <template v-else>在线更新会下载分片；选择本地目录时只读取其中的清单和分片。校验通过后才替换原库。<b>更新完成后需重启应用</b>。</template>
            </p>
            <div class="row" v-if="update.hasUpdate">
              <label></label>
              <button class="primary" @click="runUpdate" :disabled="updating">
                {{ updating ? progressText : isMuseSource ? '从 Muse 同步更新' : (update.sourceIsOnline ? '下载并安装更新' : '从本地安装更新') }}
              </button>
            </div>
            <div class="row" v-if="progressText && updating">
              <label></label>
              <progress class="bar" :value="progressPercent" max="100"></progress>
              <span class="val">{{ progressPercent }}%</span>
            </div>
          </section>

          <!-- 音频分离 -->
          <section v-show="activeSection === 'separation'">
            <h3>音频分离</h3>
            <div class="row">
              <label>分离方式</label>
              <div class="seg">
                <button :class="{ on: s.separationMode === 'off' }" @click="set('separationMode', 'off')">关闭</button>
                <button :class="{ on: s.separationMode === 'instant' }" @click="set('separationMode', 'instant')">即时</button>
                <button :class="{ on: s.separationMode === 'plugin' }" @click="set('separationMode', 'plugin')">AI（插件）</button>
              </div>
            </div>
            <div class="row">
              <label>点歌后</label>
              <div class="seg">
                <button :class="{ on: s.askBeforeSeparate !== false }" @click="set('askBeforeSeparate', true)">询问是否 AI 分离</button>
                <button :class="{ on: s.askBeforeSeparate === false }" @click="set('askBeforeSeparate', false)">自动 AI 分离</button>
              </div>
            </div>
            <div class="row">
              <label>分离设备</label>
              <div class="seg">
                <button :class="{ on: s.separatorDevice === 'auto' }" @click="set('separatorDevice', 'auto')">自动</button>
                <button :class="{ on: s.separatorDevice === 'cpu' }" @click="set('separatorDevice', 'cpu')">CPU</button>
                <button :class="{ on: s.separatorDevice === 'cuda' }" @click="set('separatorDevice', 'cuda')">GPU</button>
              </div>
            </div>
            <div class="row">
              <label>分离模型</label>
              <div class="seg">
                <button :class="{ on: s.separatorModel !== 'htdemucs_ft' }" @click="set('separatorModel', 'htdemucs')">标准（快）</button>
                <button :class="{ on: s.separatorModel === 'htdemucs_ft' }" @click="set('separatorModel', 'htdemucs_ft')">精细（慢 4 倍）</button>
              </div>
            </div>

            <div class="sep-info">
              <div class="line">
                <span class="k">即时分离</span>
                <span class="v">中置声道消除，秒级完成，零依赖。<b>适合人声居中的录音</b>；对声场很宽的录音效果一般。</span>
              </div>
              <div class="line">
                <span class="k">AI 分离</span>
                <span class="v">
                  <b>Demucs</b> 神经网络分离，质量远好于中置消除，但慢（CPU 上约 0.5x 实时）、依赖重，
                  所以做成插件按需装。
                  当前状态：<b :class="sep.pluginPath ? 'ok' : 'warn'">{{ sep.pluginPath ? '已配置插件' : '未安装插件' }}</b>
                </span>
              </div>
              <div class="line" v-if="!sep.pluginPath">
                <span class="k">一键安装</span>
                <span class="v">点击下方按钮自动下载并安装 Demucs，完成后会自动写入插件路径，无需手动选择。首次安装约 200–300MB。</span>
              </div>
              <div class="line">
                <span class="k">ffmpeg</span>
                <span class="v" :class="sep.ffmpegAvailable ? 'ok' : 'warn'">
                  {{ sep.ffmpegAvailable ? '可用' : '不可用' }} — {{ sep.ffmpegDetail }}
                </span>
              </div>
            </div>

            <div class="row">
              <label>插件路径</label>
              <input class="path" :value="sep.pluginPath" readonly placeholder="点击右侧按钮自动下载安装" />
              <button class="primary" :disabled="installingSep" @click="installSepPlugin">{{ installingSep ? '正在下载安装…' : '一键下载并安装' }}</button>
              <button v-if="sep.pluginPath" @click="clearSepPlugin">清除</button>
            </div>

            <div class="row">
              <label></label>
              <button class="primary" :disabled="!sep.currentSong || busy" @click="runSeparation">
                {{ busy ? '分离中…' : '分离当前曲目' }}
              </button>
              <span class="val">{{ sep.currentSong ? sep.currentSong.name : '当前没有播放' }}</span>
            </div>
          </section>
        </div>
        </div>

        <footer>
          <span class="saved">{{ savedText }}</span>
          <button @click="close">关闭</button>
        </footer>
      </div>
    </div>
  </teleport>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  // 播放状态（App.vue 每 250ms 推一次）。只用来做下面那块「播放诊断」。
  status: { type: Object, default: () => ({}) },
})
const emit = defineEmits(['close', 'changed', 'openAuth', 'openLan'])

const bridge = window.ktv || {}
/** 默认值：设置还没加载出来时用它，避免界面上出现 NaN */
/** 主题清单：只用来渲染上面那排色块，真正的配色在 styles.css 里 */
const THEMES = [
  { id: 'dark', label: '暗夜', desc: '默认：深蓝底 + 青绿主色', bg: '#0b1016', line: '#24303d', accent: '#27cca4' },
  { id: 'midnight', label: '午夜蓝', desc: '更深更冷，主色青蓝', bg: '#070b14', line: '#1e2a44', accent: '#58b6ff' },
  { id: 'warm', label: '暖棕', desc: '包厢暖色调（琥珀）', bg: '#14100c', line: '#362b1f', accent: '#f0a63c' },
  { id: 'light', label: '浅色', desc: '白天 / 亮房间', bg: '#eef2f7', line: '#d5dee9', accent: '#0f9d7c' },
  { id: 'neon', label: '舞台霓虹', desc: '紫红舞台灯，暗场更有氛围', bg: '#090b16', line: '#252c4c', accent: '#d45cff' },
  { id: 'jade', label: '翡翠', desc: '深绿翡翠，适合长时间观看', bg: '#07110f', line: '#213d36', accent: '#38d39f' },
]

const SETTINGS_SECTIONS = [
  { id: 'video', label: '播放与画面', icon: 'monitor', keywords: '内核 mpv libvlc 解码 硬解 软解 缓冲 流畅 歌词 逐字 逐行 颜色 调色 码率 高码率 音质 优先高码率' },
  { id: 'playback', label: '播放行为', icon: 'play', keywords: '原唱 伴唱 默认 播放 歌词 调色 颜色' },
  { id: 'theme', label: '界面主题', icon: 'palette', keywords: '主题 配色 密度 大屏 遥控器 舒适 霓虹 翡翠' },
  { id: 'diagnostics', label: '播放诊断', icon: 'activity', keywords: '诊断 卡顿 马赛克 丢帧 分辨率' },
  { id: 'source', label: '数据源', icon: 'database', keywords: '麦动 在线 源 数据源' },
  { id: 'data', label: '数据位置', icon: 'folder', keywords: '目录 路径 数据 磁盘' },
  { id: 'cache', label: '缓存', icon: 'hard-drive', keywords: '缓存 清理 文件 空间' },
  { id: 'lan', label: '手机点歌', icon: 'smartphone', keywords: '手机 局域网 二维码 端口' },
  { id: 'catalog', label: '曲库更新', icon: 'music', keywords: '曲库 更新 下载 安装' },
  { id: 'separation', label: '音频分离', icon: 'sparkles', keywords: '分离 ai demucs GPU 显卡 cpu 插件' },
]

const LYRIC_PRESETS = [
  { name: '红', color: '#ff4d4f' },
  { name: '绿（默认）', color: '#27cca4' },
  { name: '蓝', color: '#3b82f6' },
  { name: '粉红', color: '#ff6b9d' },
  { name: '紫色', color: '#b388ff' },
  { name: '灰色', color: '#9aa4b2' },
  { name: '金黄', color: '#ffd166' },
]

const MV_LAYOUT_DEFAULTS = [
  { align: 'center', x: 0, y: 0 },
  { align: 'center', x: 0, y: 0 },
]

const DEFAULTS = {
  theme: 'dark',
  playbackCore: 'mpv',
  lanEnabled: true,
  lanPort: 8088,
  videoDecoder: 'software',
  networkCachingMs: 1500,
  onlineMvQuality: '1080',
  defaultVocalMode: 'original',
  cacheMaxBytesPerSecond: 1024 * 1024,
  cacheMaxBytes: 20 * 1024 * 1024 * 1024,
  cacheDir: '',
  prefetchDepth: 3,
  pageSize: 30,
  separationMode: 'off',
  askBeforeSeparate: true,
  separatorDevice: 'auto',
  separatorModel: 'htdemucs',
  repairMode: 'off',
  cacheBeforePlay: true,
  cacheAudio: true,
  cacheVideo: true,
  cacheCoverAfterPlay: true,
  pureOnline: false,
  disableFallback: false,
  preferHighBitrate: false,
  cacheAudioDefault: true,
  cacheVideoDefault: true,
  lyricsOnVideo: true,
  lyricMode: 'auto',     // auto（优先逐字、缺失回退逐行）| word | line | pitch
  pitchDetect: false,    // 逐字显示原唱目标音高
  lyricColor: '#27cca4',     // 当前行/已唱字
  lyricNextColor: '#96acce', // 下一行/未唱字
  lyricFontScale: 1,
  mvLyricFontScale: 1,
  mvLyricLayout: MV_LAYOUT_DEFAULTS,
  mvLyricLayoutDefault: MV_LAYOUT_DEFAULTS,
  vinylScale: 1,
  audioBgBlur: 42,
  audioBgOpacity: 1,
  lyricsPos: 'bottom',   // 画面歌词位置：bottom（默认）| center
  lyricsScroll: true,    // 画面歌词滚动特效
  lyricsOffsetMs: 0,     // 全局歌词偏移（毫秒）
  songLyricOffsets: {},  // 手动逐歌偏移：songId -> 毫秒，优先级最高
  autoLyricOffsets: {},  // 兜底时长差自动校准，手动值优先
  smoothPlayback: false, // 流畅模式（去抖动），默认关（display-fps 读数不稳时会更卡）
  sourceMode: 'maidong', // maidong | online
  showLyrics: false,   // 默认只画在视频里，底部条不叠一份
  uiDensity: 'auto',   // auto | comfortable | tv
  rightPanelWidth: null, // null = 按窗口自动；数字 = 用户拖拽固定
}
const s = ref({ ...DEFAULTS })
const activeSection = ref('video')
const settingQuery = ref('')
const bodyEl = ref(null)
const visibleSettingSections = computed(() => {
  const q = settingQuery.value.trim().toLowerCase()
  if (!q) return SETTINGS_SECTIONS
  return SETTINGS_SECTIONS.filter((sec) => (sec.label + ' ' + sec.keywords).toLowerCase().includes(q))
})
watch(visibleSettingSections, (list) => {
  if (settingQuery.value.trim() && list.length && !list.some((sec) => sec.id === activeSection.value)) {
    activeSection.value = list[0].id
  }
})
watch(activeSection, () => bodyEl.value?.scrollTo?.({ top: 0, behavior: 'smooth' }))

/**
 * 播放诊断：把"现在到底在播什么"摊开给用户看。
 *
 * 用户报"卡/马赛克"时最常见的三种情况，这里能一眼分开：
 *   1. 播的其实是麦动片源（从已点/收藏里点的歌）—— 那份片源本身有损坏包
 *   2. 在线 MV 只有 480p —— 放大后就是糊的，不是解码问题
 *   3. 真的丢帧/解码报错
 */
const diag = computed(() => {
  const st = props.status || {}
  const p = String(st.filePath || '')
  // 在线 MV 的"文件名"其实是 CDN 上的一串 hash.mp4?wsSecret=...，对用户没意义，
  // 优先显示歌名，原始路径放在 title 里
  const raw = p.split('?')[0].split(/[\\/]/).pop() || ''
  const name = (st.song && st.song.name) || raw || '未播放'
  const playSource = st.song && st.song.playSource
  const source = !p ? '—'
    : st.isStream ? '在线流（边下边播）'
    : playSource === 'online' ? '在线（已缓存到本地）'
    : '本地文件 / Muse 曲库'
  const v = st.videoSize || {}
  const lost = (st.stats && st.stats.i_lost_pictures) || 0
  const dec = s.value.videoDecoder === 'software' ? '软解'
    : s.value.videoDecoder === 'hardware' ? '硬解' : '自动'
  return {
    path: p || '—',
    name,
    source,
    video: v.width ? `${v.width}×${v.height} · ${dec} · 丢帧 ${lost}` : '—',
  }
})
const cacheDir = ref('')
// 歌词偏移作用范围：global=所有歌，song=只记当前这首（兜底音源版本不同很有用）
const currentSongId = ref('')
const offsetScope = ref('global')
const currentLyricOffset = computed(() => {
  const manual = currentSongId.value ? s.value.songLyricOffsets?.[currentSongId.value] : undefined
  if (manual !== undefined) return Number(manual) || 0
  return Number(s.value.lyricsOffsetMs) || 0
})
const migrating = ref(false)
const cacheStats = ref({ count: 0, bytes: 0 })
const cacheOpen = ref(false)
const cacheFiles = ref([])

async function refreshCacheList() {
  if (!bridge.cache?.listFiles) return
  try {
    cacheFiles.value = await bridge.cache.listFiles()
    cacheStats.value = await bridge.cache.stats()
  } catch { /* 忽略 */ }
}
async function toggleCacheList() {
  cacheOpen.value = !cacheOpen.value
  if (cacheOpen.value) await refreshCacheList()
}
async function removeCacheFile(f) {
  if (!bridge.cache?.removeFile) return
  const r = await bridge.cache.removeFile(f.filename)
  if (!r.ok) { alert(r.error || '删除失败'); return }
  await refreshCacheList()
}
function fmtSize(bytes) {
  const mb = (bytes || 0) / 1024 / 1024
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(0) + ' MB'
}
function fmtDate(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const sep = ref({ ffmpegAvailable: false, ffmpegDetail: '', pluginPath: '', currentSong: null })
const appPaths = ref({})
const lan = ref({ running: false, port: 8088, url: '', addresses: [], error: '' })
const qrFailed = ref(false)
// 二维码由局域网服务自己生成（/api/qr.svg），走本机回环拿，不依赖外网
const qrUrl = computed(() => (lan.value.running ? `http://127.0.0.1:${lan.value.port}/api/qr.svg` : ''))

async function refreshLan() {
  if (!bridge.lan?.info) return
  try { lan.value = await bridge.lan.info() } catch { /* 忽略 */ }
}
async function copyLanUrl() {
  try { await navigator.clipboard.writeText(lan.value.url || '') } catch { /* 忽略 */ }
}
const catalogSource = ref('')
const catalogToken = ref('')
const MUSE_SOURCE = 'muse'
const CUSTOM_SOURCE_DEFAULT = 'https://raw.githubusercontent.com/xiaodong97/maidong-ktv/master/database_publish/database/manifest.json'
const isMuseSource = computed(() => !catalogSource.value || catalogSource.value === MUSE_SOURCE)
const syncInfo = ref({ muse: true, localVersion: null, syncStatus: '未同步', ttlDays: 30, lastSyncAt: 0, remainingMs: 0 })
const busy = ref(false)
const installingSep = ref(false)
const update = ref({ localVersion: null, remoteVersion: "", hasUpdate: false })
const checking = ref(false)
const updating = ref(false)
const progressText = ref("")
const progressPercent = ref(0)
const savedText = ref('')

const cacheInfo = computed(() => {
  const mb = cacheStats.value.bytes / 1024 / 1024
  return `${cacheStats.value.count} 个文件 / ${mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb.toFixed(0) + ' MB'}`
})

async function refresh() {
  if (!bridge.settings) return
  s.value = { ...DEFAULTS, ...(await bridge.settings.get()) }
  cacheDir.value = await bridge.cache.dir()
  if (bridge.app?.paths) appPaths.value = await bridge.app.paths()
  await refreshLan()
  catalogSource.value = s.value.catalogSource || MUSE_SOURCE
  catalogToken.value = s.value.catalogToken || ""
  await refreshSyncInfo()
  sep.value = await bridge.separator.status()
  try {
    const st = await bridge.player.status()
    cacheStats.value = st.cache || { count: 0, bytes: 0 }
    currentSongId.value = st.song?.id || ''
    offsetScope.value = currentSongId.value && s.value.songLyricOffsets?.[currentSongId.value] !== undefined ? 'song' : 'global'
  } catch { /* 忽略 */ }
}

/** 改一项设置就立刻落盘（播放器重建等副作用由主进程处理）。 */
const PLAYBACK_DEFAULTS = {
  defaultVocalMode: 'original',
  lyricColor: '#27cca4',
  lyricNextColor: '#96acce',
  lyricFontScale: 1,
  mvLyricFontScale: 1,
  mvLyricLayout: MV_LAYOUT_DEFAULTS,
  lyricsPos: 'bottom',
  lyricsScroll: true,
  lyricsOffsetMs: 0,
  songLyricOffsets: {},
  autoLyricOffsets: {},
  vinylScale: 1,
  audioBgBlur: 42,
  audioBgOpacity: 1,
}

async function resetPlaybackDefaults() {
  const defaults = { ...PLAYBACK_DEFAULTS, mvLyricLayout: mvLayoutDefaults.value.map((r) => ({ ...r })) }
  mvDrafts.value = {}
  s.value = { ...s.value, ...defaults }
  await bridge.settings.update(defaults)
  s.value = await bridge.settings.get()
  savedText.value = '已恢复默认'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

/** MV 行布局：最多 5 行，第 0 行=当前唱的行，其余行=后续预览行 */
function normalizeMvRows(rows) {
  const list = Array.isArray(rows) && rows.length ? rows : MV_LAYOUT_DEFAULTS
  return list.slice(0, 5).map((r) => ({
    align: r && (r.align === 'left' || r.align === 'right') ? r.align : 'center',
    x: Number.isFinite(Number(r && r.x)) ? Math.round(Number(r.x)) : 0,
    y: Number.isFinite(Number(r && r.y)) ? Math.round(Number(r.y)) : 0,
  }))
}
const mvRows = computed(() => normalizeMvRows(s.value.mvLyricLayout))
/** 用户保存的默认 MV 行布局（「将当前设为默认」写入，「恢复默认」读取） */
const mvLayoutDefaults = computed(() => normalizeMvRows(s.value.mvLyricLayoutDefault))
const mvLayoutDefaultText = computed(() => {
  const rows = mvLayoutDefaults.value
  const alignLabel = (a) => (a === 'left' ? '左' : a === 'right' ? '右' : '中')
  return `${rows.length} 行 · ` + rows.map((r, i) => `第${i + 1}行 ${alignLabel(r.align)}`).join(' / ')
})
// 输入框草稿：用户把数字退格到空时保持空白，不能被响应式数据立刻写回 0
const mvDrafts = ref({})
function mvOffsetValue(i, axis, fallback) {
  const k = `${i}:${axis}`
  return Object.prototype.hasOwnProperty.call(mvDrafts.value, k) ? mvDrafts.value[k] : fallback
}
function clearMvDraft(i, axis) {
  const k = `${i}:${axis}`
  if (!Object.prototype.hasOwnProperty.call(mvDrafts.value, k)) return
  const d = { ...mvDrafts.value }
  delete d[k]
  mvDrafts.value = d
}
function mvPreviewStyle(row, i) {
  const n = mvRows.value.length
  const step = 24
  const dx = Math.round((Number(row.x) || 0) * 0.25)
  const dy = Math.round((Number(row.y) || 0) * 0.25)
  const style = { top: `calc(50% + ${Math.round((i - (n - 1) / 2) * step) + dy}px)` }
  if (row.align === 'left') {
    style.left = `calc(9% + ${dx}px)`
    style.transform = 'translateY(-50%)'
  } else if (row.align === 'right') {
    style.right = `calc(9% - ${dx}px)`
    style.transform = 'translateY(-50%)'
  } else {
    style.left = `calc(50% + ${dx}px)`
    style.transform = 'translate(-50%, -50%)'
  }
  return style
}
async function updateMvRows(rows) {
  mvDrafts.value = {}
  await set('mvLyricLayout', normalizeMvRows(rows))
}
function setMvRow(i, patch) {
  const rows = mvRows.value.map((r, idx) => (idx === i ? { ...r, ...patch } : { ...r }))
  updateMvRows(rows)
}
function clampMvOffset(axis, n) {
  return axis === 'x'
    ? Math.max(-2000, Math.min(2000, Math.round(n)))
    : Math.max(-1000, Math.min(1000, Math.round(n)))
}
/** 键盘输入过程中实时更新预览（不逐键写盘，回车/失焦再保存） */
function onMvOffsetInput(i, axis, raw) {
  const k = `${i}:${axis}`
  mvDrafts.value = { ...mvDrafts.value, [k]: raw }
  if (raw === '' || raw === '-' || raw === '+' || raw === '.' || raw === '-.') return
  const n = Number(raw)
  if (!Number.isFinite(n)) return
  const rows = mvRows.value.map((r, idx) => (idx === i ? { ...r, [axis]: clampMvOffset(axis, n) } : { ...r }))
  s.value = { ...s.value, mvLyricLayout: rows }
}
function commitMvOffsetValue(i, axis, raw) {
  // 清空后直接失焦按 0 处理；正在输入（清空但还没失焦）时保持空白，不打断输入
  const text = String(raw == null ? '' : raw).trim()
  if (text === '') {
    clearMvDraft(i, axis)
    setMvRow(i, { [axis]: 0 })
    return
  }
  const n = Number(text)
  if (!Number.isFinite(n)) {
    clearMvDraft(i, axis)
    return
  }
  clearMvDraft(i, axis)
  setMvRow(i, { [axis]: clampMvOffset(axis, n) })
}
function onMvOffsetChange(i, axis, e) {
  const raw = e.target.value
  const n = Number(raw)
  const cur = mvRows.value[i]?.[axis]
  // 输入时预览已经更新到同一个值，失焦时不用重复写盘
  if (raw !== '' && Number.isFinite(n) && clampMvOffset(axis, n) === cur) {
    clearMvDraft(i, axis)
    return
  }
  commitMvOffsetValue(i, axis, raw)
}
function commitMvOffset(i, axis, e) {
  commitMvOffsetValue(i, axis, e.target.value)
  e.target.blur()
}
function addMvRow() {
  if (mvRows.value.length >= 5) return
  updateMvRows([...mvRows.value, { align: 'center', x: 0, y: 0 }])
}
function removeMvRow(i) {
  if (mvRows.value.length <= 1) return
  updateMvRows(mvRows.value.filter((_, idx) => idx !== i))
}

async function choosePitchMode() {
  s.value = { ...s.value, lyricMode: 'pitch', pitchDetect: true }
  await bridge.settings.update({ lyricMode: 'pitch', pitchDetect: true })
  s.value = await bridge.settings.get()
  savedText.value = '已保存'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

async function set(key, value) {
  s.value = { ...s.value, [key]: value }
  await bridge.settings.update({ [key]: value })
  s.value = await bridge.settings.get()
  if (key === 'lanEnabled' || key === 'lanPort') { qrFailed.value = false; await refreshLan() }
  savedText.value = '已保存'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

/** 歌词偏移：全局默认 + 每首歌单独记忆 */
async function setLyricOffset(ms) {
  if (!currentSongId.value) {
    try { currentSongId.value = (await bridge.player.status()).song?.id || '' } catch { /* 忽略 */ }
  }
  if (offsetScope.value === 'song' && currentSongId.value) {
    const map = { ...(s.value.songLyricOffsets || {}), [currentSongId.value]: ms }
    await set('songLyricOffsets', map)
  } else {
    await set('lyricsOffsetMs', ms)
  }
}
async function setOffsetScope(scope) {
  if (scope === 'song' && !currentSongId.value) {
    try { currentSongId.value = (await bridge.player.status()).song?.id || '' } catch { /* 忽略 */ }
  }
  if (scope === 'song' && !currentSongId.value) return
  // 切到「仅本首」时把当前显示值固化下来，避免滑块突然跳到 0
  if (scope === 'song' && currentSongId.value && s.value.songLyricOffsets?.[currentSongId.value] === undefined) {
    await set('songLyricOffsets', { ...(s.value.songLyricOffsets || {}), [currentSongId.value]: currentLyricOffset.value })
  }
  offsetScope.value = scope
}
async function clearSongOffset() {
  if (!currentSongId.value) return
  const manual = { ...(s.value.songLyricOffsets || {}) }
  delete manual[currentSongId.value]
  const auto = { ...(s.value.autoLyricOffsets || {}) }
  delete auto[currentSongId.value]
  s.value = { ...s.value, songLyricOffsets: manual, autoLyricOffsets: auto }
  await bridge.settings.update({ songLyricOffsets: manual, autoLyricOffsets: auto })
  s.value = await bridge.settings.get()
  savedText.value = '已恢复默认'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
  offsetScope.value = 'global'
}

/** 音频/MV 分开设置；两项都改为在线时主进程会自动进入纯在线（歌词/封面不落盘） */
async function setCacheKind(key, value) {
  await bridge.settings.update({ [key]: value })
  s.value = await bridge.settings.get()
  savedText.value = '已保存'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

/** 用户保存的默认缓存方式（「将当前设为默认」写入，「恢复默认」读取） */
const cacheDefaults = computed(() => ({
  audio: s.value.cacheAudioDefault !== false,
  video: s.value.cacheVideoDefault !== false,
}))
async function setCacheAsDefault() {
  const patch = {
    cacheAudioDefault: s.value.cacheAudio !== false,
    cacheVideoDefault: s.value.cacheVideo !== false,
  }
  await bridge.settings.update(patch)
  s.value = await bridge.settings.get()
  savedText.value = '已设为默认'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}
async function restoreCacheDefaults() {
  const audio = s.value.cacheAudioDefault !== false
  const video = s.value.cacheVideoDefault !== false
  s.value = { ...s.value, cacheAudio: audio, cacheVideo: video, pureOnline: false }
  await bridge.settings.update({ cacheAudio: audio, cacheVideo: video, pureOnline: false })
  s.value = await bridge.settings.get()
  savedText.value = '已恢复默认缓存方式'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

/** 将当前 MV 行布局保存为用户默认（行数、对齐、X/Y 偏移一起记住） */
async function setMvLayoutAsDefault() {
  const def = mvRows.value.map((r) => ({ ...r }))
  mvDrafts.value = {}
  await bridge.settings.update({ mvLyricLayoutDefault: def })
  s.value = await bridge.settings.get()
  savedText.value = '已将当前 MV 行布局设为默认'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}
/** 把当前 MV 行布局恢复成用户保存的默认布局 */
async function restoreMvLayoutDefault() {
  const def = mvLayoutDefaults.value.map((r) => ({ ...r }))
  mvDrafts.value = {}
  s.value = { ...s.value, mvLyricLayout: def }
  await bridge.settings.update({ mvLyricLayout: def })
  s.value = await bridge.settings.get()
  savedText.value = '已恢复默认 MV 行布局'
  setTimeout(() => { savedText.value = '' }, 1500)
  emit('changed')
}

async function pickDir() {
  const dir = await bridge.cache.pickDir()
  if (!dir) return
  await set('cacheDir', dir)
  cacheDir.value = dir
}

async function openDir() { await bridge.cache.openDir() }

/** 「都关」要一次改两个开关 */
async function setBothLyricsOff() {
  await set('lyricsOnVideo', false)
  await set('showLyrics', false)
}

async function installSepPlugin() {
  if (!bridge.separator?.install) { window.alert('当前版本不支持一键安装'); return }
  installingSep.value = true
  savedText.value = '正在下载并安装 Demucs，请勿关闭应用…'
  try {
    const r = await bridge.separator.install()
    if (!r?.ok) { window.alert('安装失败：' + (r?.error || '未知错误')); return }
    sep.value = await bridge.separator.status()
    savedText.value = 'Demucs 安装完成'
    setTimeout(() => { savedText.value = '' }, 3000)
  } finally {
    installingSep.value = false
  }
}

async function pickSepPlugin() {
  if (!bridge.separator?.pickPlugin) return
  const f = await bridge.separator.pickPlugin()
  if (f) sep.value = await bridge.separator.status()
}
async function clearSepPlugin() {
  await bridge.settings.update({ separatorPluginPath: '' })
  sep.value = await bridge.separator.status()
}

/** 在资源管理器里打开数据目录 */
async function openDataDir() { await bridge.cache.openDir() }

async function migrateCatalog() {
  if (!bridge.catalog?.migrate) return
  migrating.value = true
  try {
    const r = await bridge.catalog.migrate()
    if (r?.canceled) return
    if (!r?.ok) { window.alert('曲库迁移失败：' + (r?.error || '未知错误')); return }
    appPaths.value = { ...appPaths.value, catalogDir: r.newDir }
    window.alert('曲库迁移完成。建议重启应用，让所有路径状态完全刷新。')
  } catch (e) { window.alert('曲库迁移失败：' + e.message) } finally { migrating.value = false }
}

async function clearCache() {
  if (!window.confirm('确定清空所有已缓存的歌曲文件？')) return
  const r = await bridge.cache.clear()
  if (r && r.ok) {
    savedText.value = `已清理 ${r.removed} 个文件`
    setTimeout(() => { savedText.value = '' }, 2500)
  }
  await refresh()
}

async function runSeparation() {
  busy.value = true
  try {
    const r = await bridge.separator.run()
    if (!r.ok) window.alert(r.error)
  } finally {
    busy.value = false
    await refresh()
  }
}

async function refreshSyncInfo() {
  try {
    const r = await bridge.catalogUpdate?.status?.()
    if (r?.ok) syncInfo.value = { ...syncInfo.value, ...r }
  } catch { /* 忽略 */ }
}

async function saveCatalogSource() {
  update.value = { localVersion: null, remoteVersion: '', hasUpdate: false }
  const src = isMuseSource.value ? MUSE_SOURCE : catalogSource.value.trim()
  await set('catalogSource', src)
  await set('catalogToken', catalogToken.value.trim())
  await refreshSyncInfo()
}

async function useMuseSource() {
  if (catalogSource.value === MUSE_SOURCE) return
  catalogSource.value = MUSE_SOURCE
  await saveCatalogSource()
}

async function useCustomSource() {
  if (catalogSource.value && catalogSource.value !== MUSE_SOURCE) return
  catalogSource.value = CUSTOM_SOURCE_DEFAULT
  await saveCatalogSource()
}

async function openCatalogMirror() {
  try {
    if (!bridge.catalogUpdate?.openMirror) { window.alert('当前环境无法打开浏览器'); return }
    const r = await bridge.catalogUpdate.openMirror()
    if (r && r.ok === false) window.alert(r.error || '无法打开浏览器')
  } catch (e) { window.alert(e.message || String(e)) }
}

async function pickCatalogDir() {
  const dir = await bridge.cache.pickDir()
  if (!dir) return
  catalogSource.value = dir
  await saveCatalogSource()
}

async function checkUpdate() {
  checking.value = true
  try {
    const r = await bridge.catalogUpdate.check()
    if (!r.ok) { window.alert(r.error); return }
    update.value = r
    await refreshSyncInfo()
    if (!r.hasUpdate) window.alert("曲库已是最新版本 " + r.remoteVersion)
  } finally { checking.value = false }
}

async function runUpdate() {
  const size = update.value.compressedSize ? '（分片合计 ' + fmtSize(update.value.compressedSize) + '）' : ''
  const text = isMuseSource.value
    ? '从 Muse 官方同步下载并安装曲库更新？约 430MB，校验通过后替换本地曲库。'
    : update.value.sourceIsOnline
      ? '下载并安装曲库更新' + size + '？已校验的分片不会重复下载。'
      : '从所选本地来源安装曲库更新' + size + '？'
  if (!window.confirm(text)) return
  updating.value = true
  progressPercent.value = 0
  progressText.value = "准备中…"
  try {
    const r = await bridge.catalogUpdate.run()
    if (!r.ok) window.alert(r.error)
    else window.alert("更新完成，请重启应用生效")
    await refreshSyncInfo()
  } finally { updating.value = false; progressText.value = "" }
}

function onCatalogProgress(p) {
  progressPercent.value = p.percent || 0
  progressText.value = (p.detail || p.phase || "") + " " + (p.percent || 0) + "%"
}

function close() { emit('close') }

let offCatalog = null
watch(() => props.open, (v) => {
  if (v) {
    refresh()
    offCatalog = bridge.catalogUpdate ? bridge.onCatalogProgress(onCatalogProgress) : null
  } else {
    offCatalog?.()
    offCatalog = null
  }
})
</script>

<style scoped>
.mask { position: fixed; inset: 0; background: rgba(0,0,0,.66); backdrop-filter: blur(3px); z-index: 300; display: flex; align-items: center; justify-content: center; }
.dlg {
  width: min(920px, 94vw); height: min(760px, 88vh); max-height: 88vh; display: flex; flex-direction: column;
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 20px 60px rgba(0,0,0,.6);
}
header { display: flex; align-items: center; padding: 14px 18px; border-bottom: 1px solid var(--line); }
header .title { font-size: 16px; font-weight: 600; flex: 1; }
header .x { padding: 4px 10px; }
.settings-shell { flex: 1; min-height: 0; display: grid; grid-template-columns: 190px minmax(0, 1fr); }
.settings-nav {
  min-height: 0; overflow-y: auto; padding: 12px 8px;
  border-right: 1px solid var(--line); background: var(--panel-2);
}
.settings-search {
  display: flex; align-items: center; gap: 7px; margin: 0 4px 10px; padding: 7px 9px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--dim);
}
.settings-search:focus-within { border-color: var(--focus); box-shadow: 0 0 0 2px color-mix(in srgb, var(--focus) 20%, transparent); }
.settings-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--text); font: inherit; font-size: 12px; }
.settings-nav > button {
  width: 100%; display: flex; align-items: center; gap: 8px; margin-bottom: 2px;
  padding: 8px 9px; border: 0; border-radius: 8px; background: transparent;
  color: var(--dim); text-align: left; font-size: 13px;
}
.settings-nav > button:hover { background: var(--row-hover); color: var(--text); }
.settings-nav > button.active { background: var(--focus-fill); color: var(--on-focus); font-weight: 600; }
.settings-nav .nav-empty { padding: 18px 10px; color: var(--dim-2); font-size: 12px; text-align: center; }
.body { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 18px 14px; }
section { padding: 14px 0; border-bottom: 1px solid var(--line); }
section:last-child { border-bottom: none; }
h3 { margin: 0 0 10px; font-size: 13px; color: var(--gold); font-weight: 600; }

.row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.row label { width: 90px; flex: none; font-size: 13px; color: var(--dim); }

/* 主题选择器：每个按钮左边一个小色块（底色 + 主色圆点），一眼看出是什么配色 */
.seg.themes button { display: flex; align-items: center; gap: 6px; }
.seg .sw {
  width: 16px; height: 16px; border-radius: 5px; border: 1px solid;
  display: inline-flex; align-items: center; justify-content: center; flex: none;
}
.seg .sw b { width: 7px; height: 7px; border-radius: 50%; }
.row input[type=range] { flex: 1; min-width: 0; accent-color: var(--focus); }
.row .val { font-size: 12px; color: var(--dim); min-width: 76px; text-align: right; }
.row .val.wide { flex: 1; text-align: left; }
.row .path {
  flex: 1; min-width: 0; background: var(--panel-2); color: var(--text);
  border: 1px solid var(--line); border-radius: 6px; padding: 6px 9px; font-size: 12px;
}
.row button { padding: 6px 12px; font-size: 12px; }
.row button.danger { color: var(--accent-text); }
.row button.primary { background: var(--focus-fill); border-color: var(--focus-border); }

.seg { display: flex; gap: 4px; }
.seg button { padding: 6px 14px; font-size: 13px; }
.seg.colors { flex-wrap: wrap; align-items: center; }
.seg.colors button.swatch { width: 22px; height: 22px; padding: 0; border-radius: 50%; border: 2px solid transparent; }
.seg.colors button.swatch.on { border-color: var(--text); box-shadow: 0 0 0 2px var(--panel); }
.row input[type=color] { width: 30px; height: 26px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: transparent; cursor: pointer; }
.seg button.on { background: var(--focus-fill); border-color: var(--focus); color: var(--on-focus); font-weight: 600; }

.reset-row { display: flex; align-items: center; gap: 10px; margin-top: 14px; }
.reset-btn { padding: 7px 14px; font-size: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--btn); color: var(--text); cursor: pointer; white-space: nowrap; }
.reset-btn:hover { border-color: var(--focus); color: var(--focus); }
.reset-hint { margin: 0; }
.slider-wrap { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; }
.slider-wrap input[type="range"] { flex: 1; min-width: 0; accent-color: var(--focus); cursor: pointer; }
.slider-wrap .val { flex: none; width: 46px; text-align: right; font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.hint { margin: 0 0 12px 100px; font-size: 12px; color: var(--dim-2); line-height: 1.6; }
.hint b { color: var(--text-2); }

.sep-info { margin: 0 0 12px 100px; display: flex; flex-direction: column; gap: 6px; }
.sep-info .line { display: flex; gap: 8px; font-size: 12px; }
.sep-info .k { flex: none; width: 62px; color: var(--dim); }
.sep-info .v { color: var(--dim-2); line-height: 1.6; }
.sep-info .v.ok { color: var(--focus); }
.sep-info .v.warn { color: var(--gold); }

.bar { flex: 1; height: 8px; accent-color: var(--focus); }
.path-text { font-size: 12px; color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hint code { background: var(--row-hover); padding: 1px 5px; border-radius: 4px; color: var(--text-2); }
footer { display: flex; align-items: center; padding: 12px 18px; border-top: 1px solid var(--line); }
footer .saved { flex: 1; font-size: 12px; color: var(--focus); }
footer button { padding: 7px 18px; }

/* 手机点歌：二维码与地址 */
.qr { display: flex; justify-content: center; padding: 8px 0 4px; }
.qr img { width: 168px; height: 168px; background: #fff; border-radius: 10px; padding: 8px; }
.val.mono { font-family: Consolas, ui-monospace, monospace; font-size: 13px; }
.hint.warn-hint { color: var(--gold); }

/* 缓存文件列表 */
.cache-list { margin: 0 0 12px 100px; max-height: 220px; overflow-y: auto;
  border: 1px solid var(--line); border-radius: 8px; background: var(--panel-2); }
.cache-row { display: flex; align-items: center; gap: 10px; padding: 6px 10px; font-size: 12px;
  border-bottom: 1px solid var(--line); }
.cache-row:last-child { border-bottom: 0; }
.cache-row .cname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cache-row .cbitrate { flex: none; width: 78px; text-align: right; color: var(--dim-2); }
.cache-row .csize { flex: none; width: 74px; text-align: right; color: var(--dim); }
.cache-row .ctime { flex: none; width: 74px; color: var(--dim-2); }
.cache-row .cplay { flex: none; color: var(--focus); }
.cache-row button { padding: 3px 10px; font-size: 12px; }
input.num { width: 90px; }

/* MV 歌词行布局编辑器 */
.mv-layout-editor {
  margin: 4px 0 12px 100px; padding: 12px;
  border: 1px solid var(--line); border-radius: 10px; background: var(--panel-2);
}
.mv-layout-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
.mv-layout-title { font-size: 13px; font-weight: 600; color: var(--text); }
.mv-layout-tip { font-size: 11px; color: var(--dim-2); }
.mv-layout-body { display: flex; gap: 14px; align-items: flex-start; flex-wrap: wrap; }
.mv-layout-preview {
  position: relative; flex: 0 0 250px; height: 144px;
  border-radius: 8px; background: #000; overflow: hidden; border: 1px solid var(--line);
}
.mv-preview-row {
  position: absolute; white-space: nowrap; font-size: 13px; font-weight: 700; color: #fff;
  text-shadow: 1px 1px 0 #000, -1px 1px 0 #000, 1px -1px 0 #000, -1px -1px 0 #000;
}
.mv-preview-row:first-child { color: var(--lyric-color, #27cca4); }
.mv-preview-row:not(:first-child) { color: var(--lyric-next, #96acce); }
.mv-layout-rows { flex: 1; min-width: 240px; display: flex; flex-direction: column; gap: 6px; }
.mv-layout-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mv-row-label { width: 46px; flex: none; font-size: 12px; color: var(--dim); }
.seg.mv-align button { padding: 4px 9px; font-size: 12px; }
.mv-off { display: flex; align-items: center; gap: 3px; font-size: 11px; color: var(--dim-2); }
.mv-off input {
  width: 64px; padding: 4px 6px; font-size: 12px; text-align: right;
  background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 6px;
}
.mv-off input:focus { outline: 2px solid var(--focus); outline-offset: 0; }
/* 隐藏数字输入框的上下箭头，给键盘输入留出空间；键盘上下键仍可微调 */
.mv-off input::-webkit-outer-spin-button,
.mv-off input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.mv-off input[type="number"] { -moz-appearance: textfield; appearance: textfield; }
.mv-del { padding: 3px 8px; font-size: 14px; line-height: 1; color: var(--accent-text); }
.mv-del:disabled { opacity: .35; cursor: not-allowed; }
.mv-add {
  margin-top: 2px; padding: 6px 12px; font-size: 12px;
  border: 1px dashed var(--line); border-radius: 8px; background: transparent; color: var(--text-2);
}
.mv-add:hover:not(:disabled) { border-color: var(--focus); color: var(--focus); }
.mv-add:disabled { opacity: .45; cursor: not-allowed; }
</style>
