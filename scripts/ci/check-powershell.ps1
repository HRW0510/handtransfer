# PowerShell 自检：语法是否合法 + 含中文的脚本是否带 UTF-8 BOM
#
# 为什么查 BOM：Windows PowerShell 5.1 按 GBK 读无 BOM 的脚本，
# 中文会变成乱码并报"字符串缺少终止符"。这个坑我们踩过两次。
#
# 本地跑：  pwsh ./scripts/ci/check-powershell.ps1
# CI 跑：   同上（ubuntu-latest 自带 pwsh）

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$files = Get-ChildItem -Path $root -Recurse -Filter *.ps1 -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '[\\/]\.(git|venv|tools|tmp2)[\\/]' }

$bad = 0
Write-Host "检查 $($files.Count) 个 .ps1"

foreach ($f in $files) {
    $rel = $f.FullName.Substring($root.Length).TrimStart('\', '/')

    # 1) 语法
    $tokens = $null
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors -and $errors.Count -gt 0) {
        Write-Host "❌ 语法错误：$rel"
        foreach ($e in $errors) { Write-Host "    行 $($e.Extent.StartLineNumber)：$($e.Message)" }
        $bad++
        continue
    }

    # 2) 含非 ASCII 字符的脚本必须有 BOM
    $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
    $hasNonAscii = $false
    foreach ($b in $bytes) { if ($b -gt 127) { $hasNonAscii = $true; break } }
    if ($hasNonAscii) {
        $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
        if (-not $hasBom) {
            Write-Host "❌ 含中文但缺 UTF-8 BOM：$rel"
            Write-Host "    修：用 VS Code 右下角编码选 'UTF-8 with BOM' 保存"
            $bad++
        }
    }
}

if ($bad -gt 0) {
    Write-Host "`n共 $bad 个问题"
    exit 1
}
Write-Host "✅ PowerShell 自检通过"
exit 0
