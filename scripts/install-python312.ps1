# 一键安装 Python 3.12（不动系统 PATH、不需要管理员）
#
# 为什么需要：项目用的 ctranslate2 只有到 3.13 的轮子，3.14 装不上。
#
# 用法（在仓库根目录，或在任意位置双击也行）：
#   powershell -ExecutionPolicy Bypass -File .\scripts\install-python312.ps1
#   powershell -ExecutionPolicy Bypass -File .\scripts\install-python312.ps1 -UseWinget
#
# 默认装到 <仓库>\.tools\python312（已 gitignore），删目录即卸载。

param(
    [string]$Version = '3.12.8',
    [string]$TargetDir = (Join-Path (Split-Path -Parent $PSScriptRoot) '.tools\python312'),
    [switch]$UseWinget,
    [string]$Proxy = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
Write-Host "仓库: $root" -ForegroundColor Cyan
Write-Host "目标: $TargetDir" -ForegroundColor Cyan

# ---- 0. 已经装过？----
# 注意：找不到 py 时原生命令会往 stderr 写一行，$ErrorActionPreference='Stop' 下会抛
# NativeCommandError。所以这里必须临时放宽，并先判断 py 是否存在。
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'SilentlyContinue'
try {
    $existing = $null
    if (Get-Command py -ErrorAction SilentlyContinue) {
        $existing = & py -3.12 -c "import sys; print(sys.executable)" 2>$null
        if ($LASTEXITCODE -ne 0) { $existing = $null }
    }
} finally {
    $ErrorActionPreference = $prevEap
}
if ($existing) {
    Write-Host "本机已有 Python 3.12：$existing" -ForegroundColor Green
    Write-Host "直接跑：powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1"
    exit 0
}
if (Test-Path (Join-Path $TargetDir 'python.exe')) {
    Write-Host "目标目录已有 Python：$TargetDir\python.exe" -ForegroundColor Green
    Write-Host "直接跑：powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1 -PythonExe `"$TargetDir\python.exe`""
    exit 0
}

# ---- 1. 先试 winget（最省事，装了就在 PATH 里）----
function Try-Winget {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
    Write-Host "尝试 winget 安装 Python $Version ..." -ForegroundColor Cyan
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try {
        & winget install -e --id "Python.Python.$($Version.Split('.')[0..1] -join '.')" `
            --scope user --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Host
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($code -ne 0) {
        Write-Host "winget 失败（退出码 $code）" -ForegroundColor Yellow
        return $false
    }
    # 刷新 PATH 后再找一次（同样要放宽错误处理，py 找不到会往 stderr 写）
    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'User') + ';' +
                [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
    $prevEap2 = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try {
        $out = $null
        if (Get-Command py -ErrorAction SilentlyContinue) {
            $out = & py -3.12 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -ne 0) { $out = $null }
        }
    } finally {
        $ErrorActionPreference = $prevEap2
    }
    if ($out) {
        Write-Host "winget 装好了：$out" -ForegroundColor Green
        return $true
    }
    return $false
}

if ($UseWinget -and (Try-Winget)) {
    Write-Host ""
    Write-Host "下一步：powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1" -ForegroundColor Green
    exit 0
}

# ---- 2. 直接下官方安装包，静默装到仓库内 ----
$dir = Join-Path $root '.tools'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$exe = Join-Path $dir "python-$Version-amd64.exe"

$sources = @(
    "https://www.python.org/ftp/python/$Version/python-$Version-amd64.exe",
    "https://mirrors.huaweicloud.com/python/$Version/python-$Version-amd64.exe",
    "https://registry.npmmirror.com/-/binary/python/$Version/python-$Version-amd64.exe"
)

if (-not (Test-Path $exe)) {
    # 自动沿用系统代理（git 能通通常就是它在起作用），也可 -Proxy 手动指定
    $effectiveProxy = $Proxy
    if (-not $effectiveProxy) {
        try {
            $reg = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
            if ($reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
                $effectiveProxy = $reg.ProxyServer
                if ($effectiveProxy -notmatch '^https?://') { $effectiveProxy = "http://$effectiveProxy" }
            }
        } catch { }
    }
    if ($effectiveProxy) { Write-Host "使用代理：$effectiveProxy" -ForegroundColor DarkGray }

    $ok = $false
    foreach ($url in $sources) {
        try {
            Write-Host "下载 $url ..." -ForegroundColor Cyan
            $iwr = @{ Uri = $url; OutFile = $exe; TimeoutSec = 300; UseBasicParsing = $true }
            if ($effectiveProxy) { $iwr['Proxy'] = $effectiveProxy }
            Invoke-WebRequest @iwr
            if ((Get-Item $exe).Length -gt 20MB) { $ok = $true; break }
            Write-Host "  文件太小（$([math]::Round((Get-Item $exe).Length/1MB,1)) MB），可能被劫持" -ForegroundColor Yellow
        } catch {
            Write-Host "  失败：$($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    if (-not $ok) {
        Write-Host ""
        Write-Host "下载失败。手动来：打开 https://www.python.org/downloads/release/python-3128/" -ForegroundColor Red
        Write-Host "下 'Windows installer (64-bit)'，安装时勾 Add python.exe to PATH，装完重开终端。"
        exit 1
    }
}
Write-Host ("安装包: {0} ({1:N1} MB)" -f $exe, ((Get-Item $exe).Length / 1MB)) -ForegroundColor Cyan

Write-Host "静默安装到 $TargetDir ..." -ForegroundColor Cyan
$installArgs = @(
    '/quiet',
    'InstallAllUsers=0',
    "TargetDir=$TargetDir",
    'Include_pip=1',
    'Include_test=0',
    'Include_launcher=0',
    'AssociateFiles=0',
    'Shortcuts=0',
    'PrependPath=0'
)
$p = Start-Process -FilePath $exe -ArgumentList $installArgs -Wait -PassThru
if ($p.ExitCode -ne 0) {
    Write-Host "安装器返回 $($p.ExitCode)。换 winget 再试：-UseWinget" -ForegroundColor Red
    exit 1
}

$py = Join-Path $TargetDir 'python.exe'
if (-not (Test-Path $py)) {
    Write-Host "装完了但没找到 $py，检查安装器日志。" -ForegroundColor Red
    exit 1
}

Write-Host "验证：" -ForegroundColor Cyan
& $py --version
& $py -m pip --version

Write-Host ""
Write-Host "搞定。下一步（装项目依赖 + 自检）：" -ForegroundColor Green
Write-Host "  powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1 -PythonExe `"$py`""
