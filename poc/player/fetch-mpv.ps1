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
  powershell -NoProfile -ExecutionPolicy Bypass -File poc/player/fetch-mpv.ps1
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

$gh = "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/$Release/$Asset"
$urls = @(
    $gh,
    "https://gh-proxy.com/$gh",
    "https://ghfast.top/$gh"
)
$archive = Join-Path $runtimeDir $Asset
$downloaded = $false
$ProgressPreference = 'SilentlyContinue'
$curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
foreach ($url in $urls) {
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        try {
            Write-Host "下载 $url（第 $attempt 次）"
            if ($curlCmd) {
                & $curlCmd.Source -L --fail --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 3600 -C - -o $archive $url
                if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
            } else {
                Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing -TimeoutSec 1800
            }
            if ((Get-Item $archive).Length -lt 1MB) { throw "下载文件过小" }
            $magic = [System.IO.File]::ReadAllBytes($archive)[0..5] -join ','
            if ($magic -ne '55,122,188,175,39,28') { throw "不是合法 7z 压缩包 (magic=$magic)" }
            $downloaded = $true
            break
        } catch {
            Write-Warning "下载失败: $($_.Exception.Message)"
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
if (-not $downloaded) { throw "mpv 所有下载源均失败" }

$tmp = Join-Path $runtimeDir 'mpv-extract'
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
if ($sevenZip) {
    & $sevenZip x $archive "-o$tmp" -y | Out-Null
} else {
    & $bsdtar -xf $archive -C $tmp
}
if ($LASTEXITCODE -ne 0) {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    throw "解压 mpv 失败（exit $LASTEXITCODE）"
}

$found = Get-ChildItem -Path $tmp -Recurse -Filter 'mpv.exe' | Select-Object -First 1
if (-not $found) {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    throw "解压后没找到 mpv.exe"
}
Copy-Item $found.FullName $targetExe -Force
Remove-Item -Recurse -Force $tmp
Remove-Item -Force $archive

$ver = (& $targetExe --version 2>&1 | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or -not $ver) {
    Remove-Item -LiteralPath $targetExe -Force -ErrorAction SilentlyContinue
    throw "mpv 安装后无法运行"
}
Write-Host "mpv 已安装: $targetExe ($ver)"
