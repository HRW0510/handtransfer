[CmdletBinding()]
param(
    [ValidatePattern('^[a-z0-9][a-z0-9_-]*$')]
    [string]$Project = 'cjj-demo',
    [ValidateRange(1024, 65535)]
    [int]$Port = 8080,
    [switch]$LinksOnly
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
if (!(Get-Command docker -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI 未找到。请先启动本机 Linux 容器环境，并验证 docker version 和 docker compose version。'
}

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker 命令失败，退出码 $LASTEXITCODE。" }
}

function Write-NewPasswordFile([string]$Path) {
    $password = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew)
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($password)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally {
        $stream.Dispose()
    }
}

$endpoint = Invoke-Docker context inspect --format '{{.Endpoints.docker.Host}}'
$localEndpoint = '^(npipe:////\./pipe/|unix:///)'
if ($endpoint -notmatch $localEndpoint -or ($env:DOCKER_HOST -and $env:DOCKER_HOST -notmatch $localEndpoint)) {
    throw '演示入口要求 Docker 使用本机套接字或命名管道。'
}
$serverVersion = Invoke-Docker version --format '{{.Server.Version}}'
if ($serverVersion -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 28) {
    throw '本机回环发布要求 Docker Engine 28 或更新版本。'
}
if ((Invoke-Docker info --format '{{.OSType}}') -ne 'linux') { throw '请切换到 Linux 容器模式。' }
$composeVersion = Invoke-Docker compose version --short

$previousPort = $env:DEMO_WEB_PORT
$previousSecrets = $env:DEMO_SECRET_DIR
Push-Location -LiteralPath $root
try {
    $env:DEMO_WEB_PORT = [string]$Port
    $env:DEMO_SECRET_DIR = ".demo090a/$Project"
    if (!$LinksOnly) {
        $secretDir = Join-Path $root $env:DEMO_SECRET_DIR
        $admin = Join-Path $secretDir 'admin-password'
        $runtime = Join-Path $secretDir 'runtime-password'
        $hasAdmin = Test-Path -LiteralPath $admin -PathType Leaf
        $hasRuntime = Test-Path -LiteralPath $runtime -PathType Leaf
        if ($hasAdmin -ne $hasRuntime) { throw '演示密钥文件不成对，请恢复对应项目的原始密钥。' }
        if (!$hasAdmin) {
            $existingVolume = Invoke-Docker volume ls --quiet --filter "label=com.docker.compose.project=$Project" --filter 'label=com.docker.compose.volume=pg-data'
            if ($existingVolume) { throw '此项目已有数据库卷，请恢复对应项目的原始密钥。' }
            New-Item -ItemType Directory -Path $secretDir -Force | Out-Null
            Write-NewPasswordFile $admin
            Write-NewPasswordFile $runtime
        }
        Invoke-Docker compose -p $Project config --quiet
        Invoke-Docker compose -p $Project up -d --build
    }
    $mapping = Invoke-Docker compose -p $Project port web 8080
    if ($mapping -notmatch '^127\.0\.0\.1:(\d+)$') { throw '未找到预期的 Web 回环端口。' }
    $origin = "http://127.0.0.1:$($Matches[1])"
    $entry = Invoke-Docker compose -p $Project logs --no-log-prefix init |
        Where-Object { $_ -match '^\{"classroom":' } | Select-Object -Last 1
    if (!$entry) { throw '初始化日志没有种子课堂 UUID，请检查 init 服务。' }
    $seed = $entry | ConvertFrom-Json
    $id = ([guid]$seed.classroom).ToString()
    $ready = $null
    for ($attempt = 0; $attempt -lt 10 -and !$ready; $attempt++) {
        try { $ready = Invoke-RestMethod "$origin/readiness" -TimeoutSec 3 }
        catch { Start-Sleep -Milliseconds 500 }
    }
    if ($ready.status -ne 'ready') { throw 'Web 代理尚未返回 API 就绪状态。' }
    foreach ($user in $seed.teacher, $seed.student) {
        $snapshot = Invoke-RestMethod "$origin/api/classroom/v1/classrooms/$id/snapshot" -Headers @{'X-Development-User' = $user} -TimeoutSec 5
        if ($snapshot.classroom_id -ne $id) { throw "种子课堂核验失败（$user）。" }
    }
    Write-Output "Docker Engine $serverVersion / Compose $composeVersion"
    Write-Output "Web     $origin/"
    Write-Output "Teacher $origin/?user=$($seed.teacher)&classroom=$id"
    Write-Output "Student $origin/?user=$($seed.student)&classroom=$id"
} finally {
    $env:DEMO_WEB_PORT = $previousPort
    $env:DEMO_SECRET_DIR = $previousSecrets
    Pop-Location
}
