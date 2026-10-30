<#
  把 faster-whisper 模型直接下进仓库，不走 HuggingFace 缓存
  （缓存那条路在国内经常 401 / 卡在 0 字节，绕开它最省事）

  用法（在仓库根目录）：
    powershell -ExecutionPolicy Bypass -File .\scripts\fetch-model.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\fetch-model.ps1 -Model base
    powershell -ExecutionPolicy Bypass -File .\scripts\fetch-model.ps1 -Model small -Mirror https://hf-mirror.com

  说明：
    - 用 curl 的断点续传（-C -），断了重跑同一条命令就接着下
    - 下完的文件在 whr-algorithm/speech/models/<模型名>/，已被 .gitignore 忽略
    - 之后 transcribe.py 见到同名模型会自动优先用本地目录，不再联网
#>
param(
    [ValidateSet('tiny', 'base', 'small', 'medium', 'large-v3')]
    [string]$Model = 'small',

    [string]$Mirror = 'https://hf-mirror.com',

    [string]$OutRoot = ''
)

$ErrorActionPreference = 'Stop'

if (-not $OutRoot) {
    $OutRoot = Join-Path (Split-Path -Parent $PSScriptRoot) 'whr-algorithm\speech\models'
}

$repo = "Systran/faster-whisper-$Model"
$dest = Join-Path $OutRoot $Model

Write-Host "模型：$Model（$repo）" -ForegroundColor Cyan
Write-Host "存放：$dest"
New-Item -ItemType Directory -Path $dest -Force | Out-Null

# ---- 1. 文件清单：优先问镜像的 API，问不到就用固定清单 ----
$files = @('config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt', 'preprocessor_config.json')
try {
    $api = Invoke-RestMethod -Uri "$Mirror/api/models/$repo" -TimeoutSec 20 -ErrorAction Stop
    if ($api.siblings) {
        $files = @($api.siblings.rfilename | Where-Object { $_ -notmatch '^\.git' })
        Write-Host "从镜像拿到 $(($files | Measure-Object).Count) 个文件" -ForegroundColor DarkGray
    }
} catch {
    Write-Host "拿不到文件列表（$($_.Exception.Message)），用默认清单" -ForegroundColor DarkGray
}

# ---- 2. 逐个下载（curl 自带断点续传 + 重试）----
$failed = @()
foreach ($f in $files) {
    $out = Join-Path $dest $f
    $url = "$Mirror/$repo/resolve/main/$f"
    $dir = Split-Path -Parent $out
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

    Write-Host ""
    Write-Host ">>> $f" -ForegroundColor Cyan
    & curl.exe -L --retry 10 --retry-delay 3 --retry-all-errors --connect-timeout 15 `
        -C - --progress-bar -o "$out" "$url"
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        Write-Host "    curl 退出码 $code（重跑同一条命令会接着下）" -ForegroundColor Yellow
        $failed += $f
    }
}

# ---- 3. 验收 ----
Write-Host ""
Write-Host "==== 验收 ====" -ForegroundColor Cyan
$bin = Join-Path $dest 'model.bin'
$ok = $true
if (Test-Path $bin) {
    $mb = [math]::Round((Get-Item $bin).Length / 1MB, 1)
    Write-Host ("model.bin : {0} MB" -f $mb)
    if ($mb -lt 50) {
        Write-Host "没下完（正常 small 约 460MB、base 约 145MB），重跑本脚本即可续传" -ForegroundColor Yellow
        $ok = $false
    }
} else {
    Write-Host "model.bin 不存在" -ForegroundColor Red
    $ok = $false
}
foreach ($f in $files | Where-Object { $_ -ne 'model.bin' }) {
    $p = Join-Path $dest $f
    $state = if ((Test-Path $p) -and (Get-Item $p).Length -gt 0) { 'OK' } else { '缺失' }
    Write-Host ("{0,-28} {1}" -f $f, $state)
    if ($state -ne 'OK') { $ok = $false }
}

Write-Host ""
if ($ok) {
    Write-Host "搞定。现在这样跑（不用联网，也不碰 HF 缓存）：" -ForegroundColor Green
    Write-Host "  cd D:\handtransfer"
    Write-Host "  .\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --mic 5 --model $Model"
} else {
    Write-Host "没下全。重跑同一条命令会断点续传；反复失败就看是不是网络被拦（curl 退出码 7=连不上 28=超时 35=SSL 错）" -ForegroundColor Yellow
    if ($failed) { Write-Host ("失败的文件：" + ($failed -join ', ')) }
    exit 1
}
