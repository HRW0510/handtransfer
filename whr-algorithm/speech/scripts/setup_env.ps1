# 在仓库根创建 .venv（speech + collect 共用）并装依赖（Windows PowerShell）
#
# 用法（在仓库根目录）：
#   powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1
# 国内网络慢：
#   powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1 -Mirror

param(
    [switch]$Mirror,
    [string]$PythonExe = ''
)

$ErrorActionPreference = 'Stop'
$speech = Split-Path -Parent $PSScriptRoot
Set-Location $speech
Write-Host "工作目录: $speech" -ForegroundColor Cyan

# ---- 1. 找 Python 3.12 / 3.11（3.13+ 装不上 ctranslate2）----
$pyExe = $null
if ($PythonExe) {
    if (Test-Path $PythonExe) {
        $pyExe = $PythonExe
        Write-Host "使用指定解释器: $pyExe" -ForegroundColor Green
    } else {
        Write-Host "指定的 PythonExe 不存在: $PythonExe" -ForegroundColor Red
        exit 1
    }
}
if (-not $pyExe -and (Get-Command py -ErrorAction SilentlyContinue)) {
    # PS 5.1 下 "py -3.12" 找不到版本时会往 stderr 写一行；配合 $ErrorActionPreference=Stop 会中断脚本，
    # 所以这里临时降级错误处理，靠 $LASTEXITCODE 判断。
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try {
        foreach ($v in @('3.12', '3.11')) {
            $out = & py "-$v" -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                $pyExe = ($out | Select-Object -First 1).Trim()
                Write-Host "找到 Python $v : $pyExe" -ForegroundColor Green
                break
            }
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

if (-not $pyExe) {
    # 一键脚本装到仓库内的 portable python（不在 PATH 里，这里兜底找）
    $repoRoot = Split-Path -Parent (Split-Path -Parent $speech)
    $portable = Join-Path $repoRoot '.tools\python312\python.exe'
    if (Test-Path $portable) {
        $pyExe = $portable
        Write-Host "使用仓库内置 Python: $portable" -ForegroundColor Green
    }
}

if (-not $pyExe) {
    Write-Host ""
    Write-Host "没找到 Python 3.12 / 3.11。" -ForegroundColor Red
    Write-Host "先装一个（推荐一键脚本，不用管理员）："
    Write-Host "  powershell -ExecutionPolicy Bypass -File .\scripts\install-python312.ps1"
    Write-Host "或手动：winget install -e --id Python.Python.3.12"
    Write-Host "或 https://www.python.org/downloads/release/python-3128/ 下载安装包（勾 Add python.exe to PATH）"
    Write-Host ""
    Write-Host "装完关掉终端重开，再跑本脚本。"
    exit 1
}

# ---- 2. 建虚拟环境（失败就退回到解释器自带环境）----
# 统一放在仓库根的 .venv，speech 和 collect 共用一个环境
$venv = Join-Path $repoRoot '.venv'
$py = Join-Path $venv 'Scripts\python.exe'
if (Test-Path $py) {
    Write-Host ".venv 已存在，复用" -ForegroundColor DarkGray
} else {
    Write-Host "创建虚拟环境 .venv ..." -ForegroundColor Cyan
    & $pyExe -m venv $venv
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $py)) {
        Write-Host "venv 建不出来（ensurepip 在受限环境常失败），改为直接装进:" -ForegroundColor Yellow
        Write-Host "  $pyExe" -ForegroundColor Yellow
        Remove-Item $venv -Recurse -Force -ErrorAction SilentlyContinue
        $py = $pyExe
    }
}

# ---- 2.5 代理：国内直连 PyPI / HuggingFace 常被重置，沿用系统代理 ----
$proxy = ''
try {
    $reg = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
    if ($reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
        $proxy = $reg.ProxyServer
        if ($proxy -notmatch '^https?://') { $proxy = "http://$proxy" }
    }
} catch { }
if ($proxy -and -not $Mirror) {
    $env:HTTP_PROXY = $proxy
    $env:HTTPS_PROXY = $proxy
    Write-Host "使用系统代理：$proxy" -ForegroundColor DarkGray
}

# ---- 3. 装依赖（-Mirror 时走清华源且不经代理，国内直连更快更稳）----
$pipArgs = @('-m', 'pip', 'install', '--upgrade', 'pip')
if ($Mirror) { $pipArgs += @('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple') }
if ($proxy -and -not $Mirror) { $pipArgs += @('--proxy', $proxy) }
& $py @pipArgs | Select-Object -Last 2
if ($LASTEXITCODE -ne 0) { Write-Host "升级 pip 失败（网络？试试 -Mirror）" -ForegroundColor Red; exit 1 }

$installArgs = @('-m', 'pip', 'install', '-r', 'requirements.txt')
if ($Mirror) { $installArgs += @('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple') }
if ($proxy -and -not $Mirror) { $installArgs += @('--proxy', $proxy) }
Write-Host "安装 requirements.txt（首次约 100–300MB，慢慢等）..." -ForegroundColor Cyan
& $py @installArgs | Select-Object -Last 5
if ($LASTEXITCODE -ne 0) { Write-Host "依赖安装失败（网络？试试 -Mirror）" -ForegroundColor Red; exit 1 }
if ($Mirror) { Write-Host "（已用清华镜像；模型仍走 hf-mirror，下载前建议确认代理不会干扰）" -ForegroundColor DarkGray }

# ---- 4. 自检 ----
Write-Host ""
Write-Host "自检：" -ForegroundColor Cyan
& $py 'asr/transcribe.py' --check
$code = $LASTEXITCODE

Write-Host ""
if ($code -eq 0) {
    Write-Host "搞定。下一步（在仓库根目录跑，python 用 .\.venv\Scripts\python.exe）：" -ForegroundColor Green
    Write-Host "  python asr/transcribe.py --mic 5"
} else {
    Write-Host "自检没过，把上面的红字发群里。" -ForegroundColor Red
}
exit $code
