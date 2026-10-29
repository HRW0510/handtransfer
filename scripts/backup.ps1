# 每日备份：把远程仓库完整镜像到本地（含所有分支与历史）
#
# 为什么需要：GitHub 免费私有仓库不执行分支保护规则，
# 任何人一次 `git push --force` 都可能把 main 冲掉。
# 本地只要还有完整镜像，就能一秒恢复。
#
# 用法（在仓库根目录）：
#   pwsh -File scripts\backup.ps1
#
# 建议每天收工跑一次，或加到 Windows 任务计划。

param(
    [string]$RemoteUrl  = "https://github.com/HRW0510/handtransfer.git",
    [string]$BackupRoot = "D:\backup",
    [int]$KeepCount     = 14
)

$ErrorActionPreference = "Stop"

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$dest  = Join-Path $BackupRoot ("handtransfer-" + $stamp)

if (-not (Test-Path $BackupRoot)) {
    New-Item -ItemType Directory -Path $BackupRoot | Out-Null
}

Write-Host "备份 $RemoteUrl"
Write-Host "  -> $dest"

git clone --mirror $RemoteUrl $dest
if ($LASTEXITCODE -ne 0) {
    Write-Host "备份失败：检查网络 / 代理（git config --global http.proxy）" -ForegroundColor Red
    exit 1
}

$sizeMB = (Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("完成，{0:N1} MB" -f $sizeMB) -ForegroundColor Green

# 只保留最近 N 份，避免塞满硬盘
$all = Get-ChildItem $BackupRoot -Directory |
       Where-Object { $_.Name -like "handtransfer-*" } |
       Sort-Object Name

if ($all.Count -gt $KeepCount) {
    $all | Select-Object -First ($all.Count - $KeepCount) | ForEach-Object {
        Write-Host "清理旧备份：$($_.Name)"
        Remove-Item $_.FullName -Recurse -Force
    }
}

Write-Host "当前保留 $([Math]::Min($all.Count, $KeepCount)) 份"
