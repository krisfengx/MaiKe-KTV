<#
.SYNOPSIS
  下载精简版 ffmpeg（Windows x64 essentials）到 resources/runtime/ffmpeg/ffmpeg.exe。
  本项目不把 ffmpeg 提交进 git，首次使用前执行一次即可。

.DESCRIPTION
  程序里的 ffmpeg 只用于：探测缓存清晰度/码率、B站 DASH 合流、TS 修复/重封装。
  essentials 构建已经覆盖这些用途（matroska/mpegts/mp3/aac/flac/h264/https/pan），
  比 full build 小很多，不需要下载 full / shared 版本。

.EXAMPLE
  pwsh -File poc/player/fetch-ffmpeg.ps1
#>
param(
    [string]$Version = '9.1'
)

$ErrorActionPreference = 'Stop'

$repoRoot   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$runtimeDir = Join-Path $repoRoot 'resources\runtime'
$targetDir  = Join-Path $runtimeDir 'ffmpeg'
$targetExe  = Join-Path $targetDir 'ffmpeg.exe'

if (-not (Test-Path $targetExe)) {
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

  # 7z 解压：优先 7-Zip，Windows 10+ 自带 tar.exe 也能解 7z
  $sevenZip = $null
  foreach ($c in @('7z', "$env:ProgramFiles\7-Zip\7z.exe", "${env:ProgramFiles(x86)}\7-Zip\7z.exe")) {
    $cmd = Get-Command $c -ErrorAction SilentlyContinue
    if ($cmd) { $sevenZip = $cmd.Source; break }
    if (Test-Path $c) { $sevenZip = $c; break }
  }
  $bsdtar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not $sevenZip -and -not (Test-Path $bsdtar)) {
    throw "没找到 7z 或系统 tar.exe，无法解压 .7z。请先装 7-Zip 再跑本脚本。"
  }

  $asset = "ffmpeg-$Version-essentials_build.7z"
  $archive = Join-Path $runtimeDir $asset
  $gh = "https://github.com/GyanD/codexffmpeg/releases/download/$Version/$asset"
  $urls = @(
    "https://www.gyan.dev/ffmpeg/builds/packages/$asset",
    $gh,
    "https://gh-proxy.com/$gh",
    "https://ghfast.top/$gh",
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.7z"
  )

  $downloaded = $false
  $ProgressPreference = 'SilentlyContinue'
  $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
  foreach ($url in $urls) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      try {
        Write-Host "下载 $url（第 $attempt 次）"
        if ($curlCmd) {
          # curl 支持 -C - 断点续传，网络不稳时比 Invoke-WebRequest 可靠
          & $curlCmd.Source -L --fail --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 3600 -C - -o $archive $url
          if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
        } else {
          Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing -TimeoutSec 1800
        }
        if ((Get-Item $archive).Length -lt 10MB) { throw "下载文件过小" }
        $magic = [System.IO.File]::ReadAllBytes($archive)[0..5] -join ','
        if ($magic -ne '55,122,188,175,39,28') { throw "不是合法 7z 压缩包 (magic=$magic)" }
        $downloaded = $true
        break
      } catch {
        Write-Warning "下载失败: $($_.Exception.Message)"
        # 只保留头部合法的半成品供续传；否则删掉重下
        $keepPartial = $false
        if (Test-Path $archive) {
          if ((Get-Item $archive).Length -ge 6) {
            $m = [System.IO.File]::ReadAllBytes($archive)[0..5] -join ','
            $keepPartial = ($m -eq '55,122,188,175,39,28')
          }
        }
        if (-not $keepPartial -and (Test-Path $archive)) {
          Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
        }
      }
    }
    if ($downloaded) { break }
  }
  if (-not $downloaded) { throw 'ffmpeg 所有下载源均失败' }

  $tmp = Join-Path $runtimeDir 'ffmpeg-extract'
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null

  Write-Host "解压 $archive"
  if ($sevenZip) {
    & $sevenZip x $archive "-o$tmp" -y | Out-Null
  } else {
    & $bsdtar -xf $archive -C $tmp
  }
  if ($LASTEXITCODE -ne 0) { throw "解压失败，exit=$LASTEXITCODE" }

  $found = Get-ChildItem -Path $tmp -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
  if (-not $found) { throw '解压后未找到 ffmpeg.exe' }
  Copy-Item -LiteralPath $found.FullName -Destination $targetExe -Force

  Remove-Item -Recurse -Force $tmp
  Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
} else {
  Write-Host "ffmpeg 已存在: $targetExe"
}

# 验证：可执行文件 + 项目实际用到的 muxer/协议/解码器/滤镜
$verRaw = & $targetExe -version 2>&1
$verCode = $LASTEXITCODE
$verLine = ($verRaw | Select-Object -First 1)
if ($verCode -ne 0 -or "$verLine" -notmatch 'ffmpeg version') {
  throw "ffmpeg 无法运行: $verLine"
}

$muxersRaw = & $targetExe -hide_banner -muxers 2>&1
$muxers = $muxersRaw -join "`n"
foreach ($name in @('matroska', 'mpegts')) {
  if ($muxers -notmatch "\b$name\b") { throw "ffmpeg 缺少 muxer: $name" }
}
$protocolsRaw = & $targetExe -hide_banner -protocols 2>&1
$protocols = $protocolsRaw -join "`n"
if ($protocols -notmatch '\bhttps\b') { throw 'ffmpeg 缺少 https 协议支持' }
$decodersRaw = & $targetExe -hide_banner -decoders 2>&1
$decoders = $decodersRaw -join "`n"
foreach ($name in @('h264', 'aac', 'mp3', 'flac', 'vorbis')) {
  if ($decoders -notmatch "\b$name\b") { throw "ffmpeg 缺少 decoder: $name" }
}
$filtersRaw = & $targetExe -hide_banner -filters 2>&1
$filters = $filtersRaw -join "`n"
if ($filters -notmatch '\bpan\b') { throw 'ffmpeg 缺少 pan 滤镜' }

Write-Host "ffmpeg 已安装并验证: $targetExe"
Write-Host "$verLine"
