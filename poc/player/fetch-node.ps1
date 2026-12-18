<#
.SYNOPSIS
  下载 Node.js 便携运行时（Windows x64）到 resources/runtime/node。
  曲库服务需要 node:sqlite；Electron 自带的 Node 版本不够新，所以单独带一份。
  本项目不把 node.exe 提交进 git，首次使用前执行一次即可。

.DESCRIPTION
  下载源按“官方 → 国内镜像”顺序回退，支持 curl 断点续传。
  只需要 node.exe 一个文件，解压后其余文件全部丢弃。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File poc/player/fetch-node.ps1
#>
param(
    [string]$Version = '22.12.0'
)

$ErrorActionPreference = 'Stop'
$repoRoot   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$runtimeDir = Join-Path $repoRoot 'resources\runtime'
$targetDir  = Join-Path $runtimeDir 'node'
$targetExe  = Join-Path $targetDir 'node.exe'

if (Test-Path $targetExe) {
    Write-Host "Node.js 已就绪: $targetExe"
    exit 0
}

New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

$zipName = "node-v$Version-win-x64.zip"
$zipPath = Join-Path $runtimeDir $zipName
$urls = @(
    "https://nodejs.org/dist/v$Version/$zipName",
    "https://npmmirror.com/mirrors/node/v$Version/$zipName",
    "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/v$Version/$zipName",
    "https://mirrors.ustc.edu.cn/node/v$Version/$zipName",
    "https://mirrors.aliyun.com/nodejs-release/v$Version/$zipName",
    "https://repo.huaweicloud.com/nodejs/v$Version/$zipName",
    "https://mirrors.bfsu.edu.cn/nodejs-release/v$Version/$zipName"
)

$downloaded = $false
$ProgressPreference = 'SilentlyContinue'
$curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
foreach ($url in $urls) {
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        try {
            Write-Host "下载 $url（第 $attempt 次）"
            if ($curlCmd) {
                & $curlCmd.Source -L --fail --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 1800 -C - -o $zipPath $url
                if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
            } else {
                Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing -TimeoutSec 900
            }
            if ((Get-Item $zipPath).Length -lt 10MB) { throw "下载文件过小" }
            $magic = [System.IO.File]::ReadAllBytes($zipPath)[0..3] -join ','
            if ($magic -ne '80,75,3,4') { throw "不是合法 zip (magic=$magic)" }
            $downloaded = $true
            break
        } catch {
            Write-Warning "下载失败: $($_.Exception.Message)"
            $keepPartial = $false
            if (Test-Path $zipPath) {
                if ((Get-Item $zipPath).Length -ge 4) {
                    $m = [System.IO.File]::ReadAllBytes($zipPath)[0..3] -join ','
                    $keepPartial = ($m -eq '80,75,3,4')
                }
            }
            if (-not $keepPartial -and (Test-Path $zipPath)) {
                Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
            }
        }
    }
    if ($downloaded) { break }
}
if (-not $downloaded) { throw 'Node.js 官方源和国内镜像均下载失败' }

$extractDir = Join-Path $runtimeDir "node-extract-$Version"
if (Test-Path $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $extractDir | Out-Null

try {
    Write-Host "解压 Node.js 运行时"
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
    $found = Get-ChildItem -Path $extractDir -Recurse -Filter 'node.exe' | Select-Object -First 1
    if (-not $found) { throw '解压后未找到 node.exe' }
    Copy-Item -LiteralPath $found.FullName -Destination $targetExe -Force
} finally {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
}

$actual = (& $targetExe --version).Trim()
if ($LASTEXITCODE -ne 0 -or $actual -ne "v$Version") {
    Remove-Item -LiteralPath $targetExe -Force -ErrorAction SilentlyContinue
    throw "node.exe 版本不匹配: 期望 v$Version，实际 $actual"
}
Write-Host "Node.js 已安装: $targetExe ($actual)"
