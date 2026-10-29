<#
  一劳永逸解决 git / pip / npm 的代理问题（Windows PowerShell 5.1 / 7 都适用）

  为什么会有这个问题：
    git 不读 Windows 系统代理（那是给浏览器用的），HTTP(S) 代理要单独配。
    所以「开关代理」这件事，浏览器、git、pip 各走各的，一换网络就翻车。

  这个脚本的做法：
    1. 把 git 里写死的 http.proxy 删掉（它会盖过环境变量，是万恶之源）
    2. 往 PowerShell 的 profile（$PROFILE）里装一段小函数：
       每次开终端自动探测代理端口，活着就设 HTTPS_PROXY/HTTP_PROXY，死了就清掉
    3. git / pip / npm / curl 都认这两个环境变量，于是全部自动跟随

  用法：
    powershell -ExecutionPolicy Bypass -File .\scripts\setup-git-proxy.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\setup-git-proxy.ps1 -Proxy http://127.0.0.1:7891

  换端口后重跑一次带 -Proxy 即可；平时切网络不用管，新开终端自动生效；
  当前终端想立刻切换：Update-ProxyEnv
#>
param(
    [string]$Proxy = 'http://127.0.0.1:7890',
    [string]$Marker = 'dsh-proxy'
)

$ErrorActionPreference = 'Stop'

# ---------- 1. 清掉 git 里写死的代理 ----------
foreach ($key in 'http.proxy', 'https.proxy') {
    $old = git config --global --get $key 2>$null
    if ($LASTEXITCODE -eq 0 -and $old) {
        git config --global --unset $key
        Write-Host "已移除 git $key（原值：$old）" -ForegroundColor Yellow
    }
}

# ---------- 2. 准备 profile 片段 ----------
$block = @"

# >>> $Marker >>>  由 scripts/setup-git-proxy.ps1 生成，别手改
`$script:DshProxyUrl = '$Proxy'

function Test-ProxyPort {
    param([string]`$Url = `$script:DshProxyUrl)
    try { `$u = [uri]`$Url } catch { return `$false }
    `$c = New-Object Net.Sockets.TcpClient
    try {
        `$ar = `$c.BeginConnect(`$u.Host, `$u.Port, `$null, `$null)
        if (-not `$ar.AsyncWaitHandle.WaitOne(150)) { return `$false }
        `$c.EndConnect(`$ar)
        return `$true
    } catch { return `$false } finally { `$c.Close() }
}

function Update-ProxyEnv {
    if (Test-ProxyPort) {
        `$env:HTTP_PROXY  = `$script:DshProxyUrl
        `$env:HTTPS_PROXY = `$script:DshProxyUrl
        Write-Host "[proxy] 已启用 `$script:DshProxyUrl" -ForegroundColor DarkGray
    } else {
        Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY -ErrorAction SilentlyContinue
        Write-Host '[proxy] 直连（代理未运行）' -ForegroundColor DarkGray
    }
}

Update-ProxyEnv
# <<< $Marker <<<
"@

$dir = Split-Path -Parent $PROFILE
if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    Write-Host "已创建目录：$dir" -ForegroundColor DarkGray
}

$current = if (Test-Path $PROFILE) { Get-Content $PROFILE -Raw -Encoding UTF8 } else { '' }

if ($current -match "# >>> $Marker >>>") {
    $pattern = "(?s)# >>> $Marker >>>.*?# <<< $Marker <<<\r?\n?"
    $current = [regex]::Replace($current, $pattern, '')
}

$newContent = ($current.TrimEnd() + "`r`n" + $block).TrimStart()
[System.IO.File]::WriteAllText($PROFILE, $newContent, (New-Object System.Text.UTF8Encoding($true)))
Write-Host "已写入 profile：$PROFILE" -ForegroundColor Green

# ---------- 3. 当前会话立即生效 ----------
. $PROFILE

Write-Host ''
Write-Host '验证：' -ForegroundColor Cyan
Write-Host "  git 全局代理: $(if ($env:HTTPS_PROXY) { '（已清空，交给环境变量）' } else { '（无）' })"
Write-Host "  当前 HTTPS_PROXY: $($env:HTTPS_PROXY)"
Write-Host ''
Write-Host '以后：换网络不用管（新开终端自动探测）；当前终端想立刻切换就敲 Update-ProxyEnv' -ForegroundColor Green
