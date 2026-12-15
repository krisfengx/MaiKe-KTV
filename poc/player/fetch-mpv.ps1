<#
.SYNOPSIS
  下载便携版 mpv（Windows x64）到 resources/runtime/mpv。
  本项目不把 mpv 提交进 git，首次使用前执行一次即可。

.DESCRIPTION
  为什么需要 mpv：maidong 分发的 .ts 片源里有周期性损坏段，libVLC 处理这种片源
  要么把视频丢到 15fps，要么让音频在 ~100 秒后彻底停摆。mpv 用 ffmpeg 系
  解复用/解码（和 Android 端 IJK 同源），同一份片源实测满帧、丢帧 0、音频全程正常。
  详见 docs/16-mv-stutter-root-cause.md。

  只需要 mpv.exe 一个文件（静态链接，无额外依赖）。

.EXAMPLE
  pwsh -File poc/player/fetch-mpv.ps1
#>
param(
    [string]$Release = '20261210',
    [string]$Asset = 'mpv-x86_64-20261210-git-afd386480c.7z'
)

$ErrorActionPreference = 'Stop'
$repoRoot   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$runtimeDir = Join-Path $repoRoot 'resources\runtime'
$targetDir  = Join-Path $runtimeDir 'mpv'
$targetExe  = Join-Path $targetDir 'mpv.exe'

if (Test-Path $targetExe) {
    Write-Host "mpv 已就绪: $targetExe"
    exit 0
}

New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

# 7z 不是必需的：Windows 10+ 自带的 bsdtar（System32\tar.exe）也能解 .7z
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

$urls = @(
    "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/$Release/$Asset",
    "https://ghfast.top/https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/$Release/$Asset"
)
$archive = Join-Path $runtimeDir $Asset
$downloaded = $false
$ProgressPreference = 'SilentlyContinue'
foreach ($url in $urls) {
    try {
        Write-Host "下载 $url"
        Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing -TimeoutSec 1800
        if ((Get-Item $archive).Length -lt 1MB) { throw "下载文件过小" }
        $downloaded = $true
        break
    } catch {
        Write-Warning "下载失败: $($_.Exception.Message)"
        if (Test-Path $archive) { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
    }
}
if (-not $downloaded) { throw "mpv 所有下载源均失败" }

$tmp = Join-Path $runtimeDir 'mpv-extract'
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
if ($sevenZip) {
    & $sevenZip x $archive "-o$tmp" -y | Out-Null
} else {
    & $bsdtar -xf $archive -C $tmp mpv.exe
}

$found = Get-ChildItem -Path $tmp -Recurse -Filter 'mpv.exe' | Select-Object -First 1
if (-not $found) { throw "解压后没找到 mpv.exe" }
Copy-Item $found.FullName $targetExe -Force
Remove-Item -Recurse -Force $tmp
Remove-Item -Force $archive

Write-Host "mpv 已安装: $targetExe"
