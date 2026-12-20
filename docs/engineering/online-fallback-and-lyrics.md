# 在线换源、Bilibili 搜索排序、封面与歌词匹配规则

- 适用范围：在线源播放（音频/MV）、Bilibili 搜索与解析、封面缓存、歌词加载与显示
- 最后核对：2026-12-20
- 关键代码：
  - `apps/shell/src/main.js`：`resolveOnlineResource` / `resolveAudioWithFullFallback` / `resolveAudioFromPlatform` / `resolveKuwoAudioFallback` / `findCatalogOnlineCandidate` / `downloadDashMedia` / `cancelCurrentOnlinePreparation`
  - `apps/shell/src/state.js`：队列/历史里的 `coverRemote` 与历史封面回写
  - `apps/shell/src/covers.js`：封面缓存与升级
  - `apps/web/src/components/VideoStage.vue`：音频舞台毛玻璃背景与 CSS `url()` 转义
  - `apps/web/src/App.vue`：歌词模式、画面歌词切换与切歌入口
  - `packages/ktv-api/src/providers/platforms/bilibili.js`：`search` / `parseLink` / `resolveMv` / `resolveAudio` / `pickBiliVideo` / `pickBiliAudio`
  - `packages/ktv-api/src/providers/online-search.js`：`biliCandidateScore` / `hasVocals` / `resolveKuwoPlaceholderFallback`
  - `packages/ktv-api/src/providers/platforms/qq.js`：QQ 搜索新接口 + 旧接口兜底、VIP 曲内部回退
  - `packages/ktv-api/src/providers/platforms/kugou.js`：酷狗搜索/热榜封面字段
  - `packages/ktv-api/src/providers/platforms/qishui.js`：平台内部兜底
  - `apps/shell/src/lyrics.js`：歌词匹配、缓存、逐字/逐行转换
  - `apps/shell/src/ass-lyrics.js`：ASS 卡拉OK字幕生成

---

## 1. 换源兜底机制

### 1.1 总开关

设置项：

```js
disableFallback: false
```

- `fallbacksDisabled()` 返回 true 时不执行跨平台兜底：统一链返回主路径原结果，酷我占位回退返回 `null`
- 平台内部的兜底（QQ/汽水/酷我占位回退）也会检查 `ctx.disableFallback`
- 兜底成功时会通过 `notify(..., 'warn'/'ok')` 告知用户实际来源，悬停提示的「音频/歌词」也反映实际平台

### 1.2 MV 模式兜底链

入口：`resolveOnlineResource(song, opts)`，条件 `song.mvId` 存在。

| 选曲平台 | 解析顺序 | 失败后的处理 |
|---|---|---|
| QQ音乐 | 1. `resolveQqMvViaApi`（官方 `GetMvUrls`）<br>2. `resolveQqMvViaWeb`（隐藏窗口抓网页播放器地址）<br>3. `probeMediaUrl` 探测直链是否真能播 | **无跨平台兜底**，失败直接返回原错误 |
| 酷我 | `resolveKuwoMvViaWeb`（`mvplay` 页拿 `vid` → `openapi/v1/www/video/playUrl` 拿 mp4） | **无跨平台兜底** |
| 网易云 | `onlinePlatforms.resolveMv` | **无跨平台兜底** |
| 酷狗 / 咪咕 / 汽水 | `onlinePlatforms.resolveMv` | **无跨平台兜底** |
| Bilibili | `onlinePlatforms.resolveMv`（DASH 视频+音频流，按清晰度选流） | 只退回 Bilibili 自己的纯音频流 `resolveAudio`（同源，不是跨平台兜底） |

补充规则：

- QQ MV 兜底条件不是“清晰度不够”，而是“完全拿不到地址”
- 酷我适配层本身只提供音频，所以酷我 MV 必须走网页 `openapi`
- **MV 模式不做“清晰度不足自动换源”**：设置 720/1080 但当前平台最高只有 480/720 时，保留当前平台结果，不会为了清晰度自动跳到别家（源站限制：QQ 未开 VIP 常见最高 480P，酷狗常见最高 720P，酷我常见单流约 360P）
- Bilibili MV 失败退回纯音频时，`kind` 会从 `mv` 变成 `audio`

> 2026-12-19 起：MV 已移除跨平台兜底。各源只解析自己的 MV，失败就如实报错；用户可自己换平台/换歌。B站 MV 失败退回自己的纯音频属于同源降级，保留。

B站 DASH 合流与中断：

- `resolveMv()` 同时请求 `fnval=4048`（DASH）和 `fnval=1`（单文件 mp4）；只有同时拿到 DASH 视频流 + 音频流才返回 `needsMerge: true`
- `downloadDashMedia()` 分别下载视频/音频，再用 ffmpeg 无损合流：

  ```bash
  ffmpeg -i video.part -i audio.part -map 0:v:0 -map 1:a:0 -c copy -f matroska output.mux.part
  ```

  输出容器是 **MKV**，不是 MP4；MKV 能无损封装 FLAC / 杜比 / AAC 等音轨
- 合流期间点“切歌”或“立即唱”会：
  1. 通过 `onlineDownloadControllers` 里的 `AbortController` 中止 `fetch`
  2. `kill()` 正在运行的 ffmpeg 进程
  3. 清理 `.part` 临时文件并把在线任务状态改回 `queued`
  4. 用 `advanceToken` 让旧切歌流程失效，立即启动下一首
- `advancing` 只保护队列状态切换；长下载不再无声无息吞掉切歌请求

### 1.3 音频模式兜底链

入口同样在 `resolveOnlineResource`，`song.mvId` 为空或 MV 失败后进入音频分支。

| 选曲平台 | 主路径 | 失败后的兜底 |
|---|---|---|
| 网易云 | 已登录：`resolveAudio` 取网易云自己的音频（`preferHighBitrate` 开则 `exhigh`，否则 `standard`） | 未登录或拿不到 → `resolveKuwoAudioFallback` 按歌名+歌手+时长找酷我音频；歌手不一致会提示“已回退酷我版本（xxx）” |
| QQ音乐 | `qq.resolveAudio`：依次尝试 `M800`(320k MP3)、`M500`(128k MP3)、`C400`、`O600`(M4A) | 拿不到 vkey（VIP/版权）时先内部按同曲名+歌手找酷我（`qq-kuwo`）；仍然失败就返回原错误，由统一兜底链继续找酷我 → 酷狗 → 网易云 → B站。歌词仍用 QQ 官方 mid |
| 汽水 | `qishui.resolveAudio` 实际走网易云音频 | 网易云失败 → 酷我音频，随后继续统一兜底链 |
| 酷我 | `resolveKuwoAudioUrl`（`convert_url3`，`preferHighBitrate` 时 `br=320kmp3`） | 返回手机端占位提示时内部进入酷狗 → 网易云 → Bilibili；主流程继续从下一家接上 |
| 酷狗 / 咪咕 | 平台自己的 `resolveAudio` | 进入统一兜底链 |

QQ 搜索风控兜底：

- 新版 `musicu.fcg / DoSearchForQQMusicDesktop` 偶发返回 `code: 2001`、`meta.is_filter: -12`、`song.list: []`
- 这时 `qq.search()` 自动退回旧版：

  ```text
  https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=&p=&n=&format=json&cr=1&new_json=1
  ```

- 旧接口返回结构与 `parseSong()` 兼容，避免风控把结果误判成“没找到”

**统一兜底链（2026-12-18 起，2026-12-20 收紧匹配）**：

```text
选曲平台主路径（含平台内部兜底）
→ 酷我 → 酷狗 → 网易云 → B站
```

- 起点平台会被跳过，不回头再搜同一家
- 主路径或平台内部已经兜底过（结果带 `fallbackPlatform` / `source: a-b`）时，从下一家继续，避免重复
- 每一家候选都要求：**歌名 + 歌手对齐**、时长接近
  - 非 B站：标题一致或互相包含，歌手前 2 字命中
  - B站：uploader 不是歌手，必须从标题中确认歌手名/前 2 字
  - B站额外排除纯音乐/伴奏/翻唱等无人声版本
  - 时长容差：`max(5 秒, 原时长 × 3%)`
- **绝不用翻唱、同名其他歌手或乱七八糟的版本顶替**：没有严格匹配的候选就不采用
- 所有平台都没有匹配原唱时返回明确错误：

  ```text
  所选平台无法播放（...），其他平台也没有找到歌名/歌手匹配的原唱版本；未使用翻唱替代。
  ```

- 直链探测明确 403/404 才换下一家；网络探测失败不误判为不可播
- 兜底结果的 `source` 记录实际链路（如 `kugou-bilibili`），`lyricPlatform/lyricId` 保持原选曲平台
- `disableFallback=true` 时整条链关闭

酷我占位回退 `resolveKuwoPlaceholderFallback` 细节：

1. 先找酷狗同曲（标题包含/被包含 + 歌手前 2 字命中）→ `kuwo-kugou`
2. 再找网易云同曲（`sameSongTitle` + 歌手前 2 字）→ `kuwo-netease`
3. 最后找 Bilibili（标题包含 + 标题里确认歌手对齐 + `hasVocals` 非纯音乐 + `durationClose`）→ `kuwo-bilibili`
4. 三条路都保持 `lyricPlatform: 'kuwo'`、`lyricId: rid`，即**歌词仍按酷我原曲加载**
5. 返回结果带 `warning`，界面会提示已自动用同曲可播版本播放

### 1.4 曲库歌曲无取流服务时的在线兜底

入口：`playCatalogSongViaOnline(song)` → `findCatalogOnlineCandidate(song)`。

按顺序尝试：

1. **网易云**：搜 10 条，`matchOnlineCandidate` 严格匹配；有 MV 优先 MV，否则已登录才取音频
2. **酷我**：严格匹配后取公开音频直链
3. **QQ音乐**：仅在已登录 QQ 时尝试

`matchOnlineCandidate` 规则：

- 标题：`titleKey`（去尾部括号后缀、小写、去标点）
  - 完全一致，或
  - 互相包含且长度差 ≤ 4
- 歌手：曲库歌手拆分后，任一个 token 与候选歌手互相包含
- 评分：标题完全一致 60 / 宽松 35，歌手命中 +30，有 `mvId` +5
- 标题/歌手含 `cover|翻唱|伴奏|dj|片段|纯音乐|钢琴|演奏|铃声|remix|串烧|live|现场|版` 扣 50
- 最终得分 < 70 不采用（宁可不匹配也不播错歌）
- 候选结果缓存 10 分钟（`catalogCandidateCache`）

### 1.5 酷我音频候选评分 `scoreKuwoAudioCandidate`

用于网易云回退酷我时挑版本：

- 标题主体必须完全一致（`kuwoTitleKey`），否则淘汰
- 基础 50；歌手命中 +60
- 时长差：
  - ≤2s +50
  - ≤5s +40
  - ≤10s +25
  - ≤20s +10
  - > `max(30s, 原时长 25%)` 直接淘汰
- 标题/歌手含 `片段|cover|翻唱|伴奏|dj|纯音乐|钢琴|吉他|弹唱|铃声|remix|串烧|live|现场|清唱|demo|抖音|变速|降调|加速|试听` 扣 15

### 1.6 缓存与来源记录

- 在线缓存 key 包含 `kind`：同一首歌的 MV 和音频不会互相顶替
- 缓存旁路 `.json` 记录：`songId`、`platform`、`audioPlatform`、`source`、`quality/videoQuality/audioQuality`、`durationDelta`、`lyricPlatform/lyricId`、`audioTitle`
- `audioPlatform` 取实际出流平台（`resolved.platform || cachedMeta.audioPlatform || resolved.fallbackPlatform || cachedMeta.sourcePlatform || song.platform`）
- 有完整 `source` + `audioPlatform` 的兜底缓存（如 `qq-kuwo-bilibili`）是合法缓存，必须命中；不能因为 `sourcePlatform` 与选曲平台不同而删掉重走在线流，否则 B站 Hi-Res 在线流抖动会导致断音/恢复续播跳转
- `lyricPlatform` 用于“该去哪找歌词”，不等同于最终歌词来源；实际来源由 `lyrics:get` 返回的 `source` 记录到 `currentSong.lyricSource`（悬停提示优先显示它）
- 时长差 `durationDelta = round(resolved.duration - song.duration)` 只作提示，**不会自动改歌词偏移**

---

## 2. Bilibili 搜索与排序规则

### 2.1 直接搜索（在线源 → Bilibili → 搜歌/搜 MV）

实现：`packages/ktv-api/src/providers/platforms/bilibili.js` 的 `search()`。

请求：

```text
GET https://api.bilibili.com/x/web-interface/search/type
  ?search_type=video
  &keyword=<cleanKeyword>
  &page=<page>
  &page_size=<1..50>
```

处理规则：

- 请求带 `buvid3/buvid4` 匿名指纹；已登录时把账号 Cookie 放前面
- 结果只保留 `type === 'video' || bvid` 的条目
- 字段映射：
  - `id/mvId` = `bvid`
  - `title` = 去 HTML 标签/实体、压缩空白的 `title`
  - `artist` = 去标签的 `author`（或 `upper.name` / `owner.name`），缺省 `Bilibili`
  - `duration` = 解析 `mm:ss` / `hh:mm:ss` 或数字秒
  - `album` = `typename`
  - `cover` = `pic`（`//` 开头补 `https:`）
  - `hasMv: true`
- **客户端不再排序/重排**：返回顺序就是 Bilibili 搜索接口的原始顺序；前端 `loadOnline` 直接 `onlineSongs.value = r.songs`
- `pageSize` 限制在 1–50；`hasMore = list.length >= pageSize && page < numPages`
- 前端“搜 MV”开关只把 `onlyMv` 传给 IPC，Bilibili provider 当前**不做额外 MV 过滤**（Bilibili 结果全部 `hasMv: true`）

热门 `hot()` 同理：走 `x/web-interface/popular`，保持 Bilibili 热门原始顺序。

### 2.2 粘贴链接解析 `parseLink`

支持完整 URL、`BV...`、`av...`、`?p=N` 分 P：

- 调 `x/web-interface/view?bvid=...` 或 `?aid=...`
- 单 P：`id = bvid`，`title` 为视频标题，`artist` 为 UP 主名，`album` 为分区名
- 多 P：`id = BVxxx_pN`，`title` 取第 N P 的 `part`，`duration` 取该 P 时长，`album` 取合集总标题
- `mvId = id`，`hasMv: true`
- 解析结果直接作为在线曲目进列表/队列

### 2.3 Bilibili 作为兜底音源时的候选匹配与排序

注意：这不是直接搜索列表的排序，而是兜底找 Bilibili 同曲音频时的内部规则。有两处入口：

1. **统一兜底链** `resolveAudioFromPlatform(song, 'bilibili', ctx)`
2. **酷我占位回退** `resolveKuwoPlaceholderFallback()` 里的 B站阶段

#### 统一兜底链入口

搜索词：

```text
normalizeOnlineTitle(stripTitleBrackets(歌名)) + ' ' + 歌手
page = 1, pageSize = 12
```

`normalizeOnlineTitle()` 会转小写、去空格、去括号/书名号/下划线/连字符等。

每条候选必须同时通过四道硬过滤：

- **标题**：`t.includes(title) || title.includes(t)`

  用“完整标题包含关系”，不再用 `sameSongTitle()`，避免 `【MV首播】...《歌名》` 在第一个括号处被截断成空。

- **歌手**：B站 `artist` 是 UP 主，不等于歌手，因此要求：
  - UP 主名包含歌手前 2 字，或
  - 归一化标题包含完整歌手名，或
  - 归一化标题包含歌手前 2 字

  没有歌手信息时不拦。

- **有人声**：`hasVocals(t)` 排除：

  ```text
  伴奏 / 纯音乐 / 和声 / 无人声
  inst / instrumental / karaoke
  cover / 翻唱 / 串烧 / 鼓谱 / 音高测量 / 清唱 / demo / 试听
  ```

- **时长**：`durationClose(candidate.duration, expected)`，容差 `max(5 秒, 原时长 × 3%)`；没有原时长时不拦。

#### 酷我占位回退入口

搜索词同样是 `歌名 + 歌手`，`pageSize = 10`。

硬过滤：

- 标题包含/被包含（原始标题 NFKC 归一化）
- 标题里确认歌手对齐（歌手名或前 2 字），避免拿 UP 主当歌手
- `hasVocals`
- `durationClose`

#### 评分函数 `biliCandidateScore(title, duration, expected)`

标题先做 NFKC 归一化，再按规则打分：

| 条件 | 分值 |
|---|---|
| 标题含 `hi-res/hires/无损/lossless/flac/高解析/母带/master/hifi/高保真/录音棚/studio/杜比/dolby/atmos/全景声/发烧/大声听/百万豪装` | +100 |
| 标题含 `4k/1080p/蓝光/bd` | +10 |
| 标题含 `live/现场/演唱会/巡演/concert/dj/remix/加速/降调/变速` | -80 |
| 时长差 | `-2 * min(|duration - expected|, 60)` |

排序：

1. `biliCandidateScore` 降序
2. 统一兜底链同分时保持搜索返回顺序；酷我占位回退再按 `|duration - expected|` 升序
3. 依次尝试候选；`resolveAudio` 返回的实际分 P 时长还要再过一次 `durationClose`，不通过就换下一个

#### 硬规则

```text
歌名 + 歌手必须对齐
```

没有同歌手候选时**不会**放宽到“同曲名、同时长的其他歌手版本”，也不会用翻唱顶替。

### 2.4 Bilibili 清晰度与音频选择

设置映射 `qnForQuality`：

| 设置值 | qn | 说明 |
|---|---|---|
| `auto` | 120 | 请求 B站最高档（当前为 4K），源站按账号权限回落 |
| `4k` / `2160` | 120 | 4K |
| `4khdr` | 126 | 4K HDR（UI 当前未暴露） |
| `1080h` / `127` | 127 | 1080P 高码率 |
| `1080` | 116 | 1080P |
| `720` | 64 | 720P |
| `480` | 32 | 480P |
| `360` | 16 | 360P |

视频选择 `pickBiliVideo`：

- 优先 `id === 目标 qn`
- 否则按高度差、高于目标略罚、编码优先级（H.264 `avc1` 优先，其次 HEVC，再其他）打分
- 只有 DASH 同时拿到视频流 + 音频流才合流（`needsMerge: true`），由内嵌 ffmpeg 合成 mkv；单文件 `fnval=1` durl 最高通常只有 720P，只作回退

音频选择 `pickBiliAudio`：

- Hi-Res 开启：优先 `30251`(FLAC Hi-Res) → `30250`(杜比全景声) → 带宽最高
- Hi-Res 关闭：排除 30250/30251，取普通最高码率
- 标签：`30251` → `FLAC 24bit（Hi-Res无损）`，`30250` → `杜比全景声`，其他按 `bandwidth/1000` 显示 `AAC xxxkbps`
- 某些账号 Hi-Res 只在 `qn=127` 的 DASH 响应返回，代码会在必要时补查一次 `qn=127`

---

## 3. 歌词匹配规则

### 3.1 查询词生成 `_lyricQuery(song)`

1. 原始名取 `song.title || song.name`
2. 如果含中文书名号 `《...》`，优先取书名号里的内容
3. `cleanTitle`：
   - 去掉 `(HD|MV|DJ版|Live|伴奏|原版|国语|粤语|日语|英语...)` 括号后缀
   - 去掉 `[...]`
4. 去前导 `【...】`
5. 去掉开头 2–8 个中英文/数字后紧跟 `《`、`【`、`(` 的前缀（UP 主/频道名前缀）
6. 按 ` - ` / ` — ` / ` | ` 取第一段
7. 去掉 `(TV|Live|现场|片段|MV|HD...)` 括号
8. 去掉 `4K|8K|1080P|720P|超清|高清|修复版|重制版|完整版`
9. 压缩空白
10. 歌手取 `song.artist || song.singer` 的 `primarySinger`（按 `、,，/&` 取第一个）

例：

```text
【4K 60FPS修复】林俊杰《崇拜》LIVE JJ20演唱会武汉站-超清官摄
→ name = 崇拜
→ singer = 林俊杰音乐星球
```

### 3.2 标题匹配 `titleMatches(query, candidate)`

归一化 `normalizeTitle`：

- 先 `cleanTitle`，转小写，去掉空格、标点、括号等

匹配条件（满足任一）：

1. 归一化后完全相等
2. 包含关系：短串长度 ≥ 2，且 `短串长度 / 长串长度 >= 0.7`
3. 字符多重集 Dice 相似度 `>= 0.7`

另：网易云候选歌词如果含连续 `**`（`looksCensored`）会跳过，优先未和谐版本。

### 3.3 各平台歌词路径

#### 普通平台曲目（非 Bilibili）

以 `lyricPlatform` + `lyricId` 为准（优先 `song.lyricPlatform/lyricId`，否则 `platform/platformId`）：

- 酷我：用该曲目自己的歌词 id，保证与实际播放版本对齐
- QQ：用 QQ 官方 mid；优先 QRC 逐字，逐行 LRC 由同一份逐字轴生成
- 网易云：用网易云 id 取 LRC + YRC
- 酷狗：用 hash 取 KRC 逐字 / LRC
- 咪咕：用 `lyricUrl` 或搜索匹配

音源回退到其他平台时：

- 如果当前结果只有逐行，而**原始平台**能提供真逐字（网易云 YRC / QQ QRC / 酷狗 KRC），会尝试第二歌词源并优先采用逐字版本
- 回退平台没歌词或只有逐行时，可回退到原始平台歌词，并带 `fallbackToOriginalPlatform: true`
- 例：QQ VIP 曲回退酷我音频，歌词仍按 QQ 官方 mid 加载；酷我占位回退酷狗/网易云/Bilibili，歌词仍按酷我原曲 id 加载

#### Bilibili 曲目

Bilibili 视频本身没有平台歌词，`lyricPlatform === 'bilibili'` 时走 `findLyricsAcrossPlatforms(song)`：

```text
QQ音乐 → 网易云 → 酷我 → 酷狗 → 咪咕
```

每一步都做标题严格匹配，宁可不显示也不拿别的歌硬套：

1. **QQ**：`fetchFromQQ(name, singer)`，拿到 mid 后再尝试 QRC 逐字；失败退回普通 LRC
2. **网易云**：`searchCandidates(name, singer)` 取前 3 个候选，跳过空歌词/被和谐歌词；解析 YRC 逐字
3. **酷我**：`searchKuwoId(name, singer)` → `fetchFromKuwo(id)`
4. **酷狗**：`searchKugouHash(name, singer, duration)` → `fetchFromKugou(hash, song)`（KRC 逐字）
5. **咪咕**：通过 `searchPlatform('migu', ...)` 取候选，标题匹配后取 LRC

命中后写入缓存：

```text
<dataRoot>/lyrics/<songKey>.lrc
<dataRoot>/lyrics/<songKey>.yrc.json    (逐字 words)
<dataRoot>/lyrics/<songKey>.lyric-meta.json
```

meta 示例（《崇拜》B 站视频）：

```json
{
  "source": "kuwo",
  "lyricId": "15974704",
  "searchTitle": "崇拜",
  "wordLevel": false
}
```

### 3.4 缓存与失效规则

- 缓存校验用 `_isStaleFor(meta, platform, id, song)`：
  - 网易云 / QQ / 酷狗 / 咪咕：平台 + 对应 id 必须一致
  - 酷我：`source === 'kuwo'` 时校验 `kuwoId`；否则用 `searchTitle` 校验
  - Bilibili：meta 必须有 source 且不能是 `bilibili`，`searchTitle` 必须等于当前 `_lyricQuery` 的 `name`
- 用户导入歌词 `source: 'user'` 永远优先，不做平台来源校验、不自动覆盖
- Bilibili 旧缓存若只有逐行，而来源是 QQ/网易云/酷狗（有官方逐字），会判定过期并重取升级
- QQ QRC 旧解析器版本（`qrcParser < QRC_PARSER_VERSION`）会自动重取
- 酷狗老缓存若 `wordLevel !== true`，后台补一次 KRC 真逐字并通知界面刷新
- 无逐字的老缓存，后台尝试按 `neteaseId` 补一次 YRC；补到后通过 `onWordsReady` 推送

---

## 4. 逐字 / 逐行与显示规则

### 4.1 数据形态

- **真逐字（wordLevel: true）**：来自网易云 YRC、QQ QRC、酷狗 KRC，或用户导入的逐字文件
- **逐行（wordLevel: false）**：普通 LRC

`ensureBoth` 保证缓存里同时有：

- `lrc`：逐行文本
- `words`：逐字数组 `[{ time, duration, words: [{ t, d, text }] }]`

没有真逐字时，`synthesizeWordsFromLrc(lrc)` 会生成**合成字轴**：

- 分词：每个汉字一个 token；连续英文字母/数字作为一个 token；其他非空白字符单独 token
- 行时长：`parseLrc` 中下一行时间戳减当前行，最后一行默认 5000ms，最小 300ms
- 每个 token 平均分配行时长，单 token 最短 80ms

注意：合成字轴不是真实演唱时间，只是让逐字样式能动起来；`wordLevel` 仍为 `false`，`auto` 模式不会把它当逐字歌词。

### 4.2 歌词模式 `lyricMode`

| 模式 | 行为 |
|---|---|
| `auto`（默认） | 只有 `wordLevel === true` 且有 words 时才用逐字；否则按逐行 |
| `word` | 强制逐字；没有真逐字时使用合成字轴（仍按逐字渲染） |
| `line` | 强制逐行，忽略 words |

UI 切换 `setLyricMode` 只写 `word` / `line`；`auto` 是设置默认值。

### 4.3 画面歌词与 ASS

`applyVideoLyrics(songId, words, lrc, wordLevel)`：

```text
useWords =
  words 非空
  且 mode !== 'line'
  且 (mode === 'word' || wordLevel === true)
```

- 逐字模式：`lines = words`
- 逐行模式：`lines = parseLrc(lrc)`
- 每条 line 的 `time` 和 word 的 `t` 都会加上歌词偏移
- 偏移优先级：逐歌手动偏移 `songLyricOffsets[songId]` > 逐歌自动偏移 `autoLyricOffsets[songId]`（当前自动计算返回 0） > 全局 `lyricsOffsetMs`
- 时长差只提示，不会自动加偏移
- 满足 `lyricsOnVideo !== false`、非 `pureOnline`、`lines.length > 0`、播放器支持 ASS（mpv）时，生成 `.ass` 挂给 mpv：
  - 逐字：`\kf` 卡拉OK扫词（合成字轴就是匀速扫词）
  - 逐行：整行显示，当前行/下一行交替样式
  - 位置：`bottom` / `center`，可配置滚动、颜色、字号、左右布局
- 不满足 ASS 条件时（纯在线模式、libVLC、无歌词）：走 `lyrics:setVideoText` 的 OSD / 底部歌词条，不生成 ASS
- 生成 ASS 后会清空 OSD 文本，避免画面出现两行歌词

### 4.4 用户导入歌词

`lyrics:import` 支持 `.lrc` / `.yrc` / `.json` / `.txt`：

- `.yrc` 或含逐字结构的 JSON：解析为逐字，`wordLevel: true`
- 普通 `.lrc` / `.txt`：逐行，`wordLevel: false`
- 导入后 `source: 'user'`，永久优先于平台缓存，任何模式都优先逐字

---

## 5. 已知限制与设计取舍

1. **Bilibili 直接搜索结果不重排**：完全信任 B 站搜索接口顺序；如果结果里混入现场/剪辑/翻唱，需要用户换关键词或换平台
2. **Bilibili 歌词不是 B 站原生字幕**：是按标题去音乐平台匹配的；标题相同但版本不同（如 Live/剪辑）时，歌词时间轴可能对不上，需要手动偏移或导入歌词
3. **Bilibili 歌词大多只有逐行**：酷我/咪咕等 LRC 会合成匀速字轴，绿色扫词不是真实逐字；只有 QQ QRC / 网易云 YRC / 酷狗 KRC 才是真逐字
4. **MV 模式不做清晰度换源**：源站给不出 720/1080 就保留当前源结果，不会为了清晰度自动切平台
5. **兜底匹配宁可失败不播错歌**：曲库歌曲在线兜底、统一兜底链、酷我音频回退都要求标题/歌手严格命中；没有原唱版本时明确报错，不会用翻唱或同名其他歌手顶替
6. **QQ 搜索风控**：新版 `musicu` 搜索可能返回空列表，代码自动退回旧版 `client_search_cp`；若两版都拿不到，才按“没找到”处理
7. **DASH 合流中可切歌**：B站 MV 合流时点切歌/立即唱会取消下载和 ffmpeg，旧流程通过 `advanceToken` 失效，不会卡住队列
8. **来源提示是链路元数据 + 探测结果**：不是音频指纹校验；Bilibili 缓存文件会用 ffmpeg 探测真实分辨率/音频编码覆盖，其他源音质可能是平台字段或大小/时长估算

---

## 6. 可能的问题（尤其「仅在线播放 / 非缓存模式」）

以下问题是**在线流本身**带来的，不是歌词或封面缓存的错误；开启缓存并让文件落盘后，大多数可以完全避免。

### 6.1 B站 Hi-Res 在线流容易缓冲 / 断音

兜底链路 `QQ → 酷我 → B站` 拿到的是 B站 DASH 音频流，Hi-Res 开启时是：

```text
FLAC 24bit / 96kHz
约 1.5–2.5 Mbps
```

线上 CDN 抖动、蓝牙耳机 96kHz→48kHz 重采样、WASAPI 设备切换都可能导致：

```text
Audio device underrun detected
restarting audio after underrun
```

表现：

- 播着播着没声音
- 进度条冻结
- 歌词条因为本地插值继续滚（已修为缓冲时停止插值）

### 6.2 恢复机制会跳回断点

播放器异常时 `PlaybackSupervisor.onFailure()` 会重新取流并 seek 回 `lastPosition`：

```js
const resumeAt = this.lastPosition
this.player.seek(resumeAt)
```

所以用户可能看到「不是从头开始，而是跳到 40s / 50s」。这是恢复续播，不是解析错位。

### 6.3 非缓存模式下没有本地文件可切

如果音频/视频缓存选了「仅在线播放」：

- 不下载
- 不读取旧缓存
- 每次都走 CDN

那么本节 6.1/6.2 的风险无法通过“切本地缓存”消除。可选缓解：

1. 关闭 B站 Hi-Res，改用普通 AAC（码率低、缓冲少）
2. 打开缓存，让歌曲下载完成后切本地播放
3. 临时切 libVLC 内核试一下（不支持变调）
4. 更保守的兜底策略：禁用跨平台兜底，QQ 拿不到就报错，不换 B站源

### 6.4 当前设计取舍

- 缓存开启时，后台下载完成后会自动把当前仍在播在线流的曲目切到本地文件，并保持进度（见 `switchCurrentToLocalCache()`）
- 缓冲超过 12 秒会触发 `buffering-stall`，交给主进程恢复，不再无限卡住
- 歌词条在 `Buffering` 状态停止插值，避免“进度条不动、歌词还在滚”

---

## 7. 封面与音频舞台规则

### 7.1 平台封面字段

- QQ：`album.mid` 拼 `https://y.gtimg.cn/music/photo_new/T002R300x300M000%s.jpg`
- 酷狗：搜索/热榜接口把专辑图放在 `trans_param.union_cover`（部分接口才有顶层 `image/album_img/pic`）；`parseSong()` 会取 `union_cover` 并把 `{size}` 替换成 `300`
- 酷我 / 网易云 / 咪咕 / 汽水：使用搜索结果自带的 `cover`
- Bilibili：搜索结果 `pic` 作为封面；作为兜底音源时通常没有独立专辑封面，优先用选曲平台自带封面

### 7.2 封面缓存与升级

`covers.js` 以 `songId` 为 key 缓存封面，并把远程图片落到本地：

- 在线结果自带 `http(s)` 封面时，即使已有旧缓存，也会后台升级并覆盖旧图
- 早期按歌名猜出的封面（如网易云猜《晴天》翻唱版）会被平台自带封面纠正
- 队列条目保存 `coverRemote`（仅 `http(s)`），`markPlayed()` 优先把它写进历史，避免历史里只留下已过期的本地文件路径
- `covers.onReady` 升级完成后会调用 `state.updateHistoryCover()` 同步更新「已唱」列表封面

### 7.3 音频舞台毛玻璃背景

`VideoStage.vue` 的音频模式背景用当前封面做模糊：

```css
.audio-bg { filter: blur(...) saturate(1.5) brightness(.88); }
```

内联 `background-image` 必须经过 `coverCssUrl()` 处理：

```js
'url("' + url.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '")'
```

原因：本地封面文件名可能含空格、括号或中文（如 `歌名 (Live) - 歌手.jpg`），未加引号的 CSS `url()` 会解析失败，导致背景模糊消失，但唱片里的 `<img src>` 仍正常显示。
