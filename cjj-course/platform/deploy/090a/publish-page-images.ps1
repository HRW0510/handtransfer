#requires -Version 7.0
[CmdletBinding(DefaultParameterSetName = 'Origin')]
param(
    [Parameter(Mandatory)][string]$Pptx,
    [Parameter(Mandatory)][string]$TaskId,
    [Parameter(Mandatory, ParameterSetName = 'Origin')][string]$Origin,
    [Parameter(Mandatory, ParameterSetName = 'TeacherLink')][string]$TeacherLink,
    [string]$PythonPath = (Join-Path $PSScriptRoot '../../server/.venv/Scripts/python.exe')
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ([Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
}
$teacher = 'teacher-010c'
$taskGuid = [guid]::Empty
if (![guid]::TryParseExact($TaskId.Trim(), 'D', [ref]$taskGuid) -or $taskGuid -eq [guid]::Empty) {
    throw '请在教师 D 页点击「复制任务 ID」，将该 ready 任务的完整 ID 传给 -TaskId。'
}
$TaskId = $taskGuid.ToString()

$address = if ($PSCmdlet.ParameterSetName -eq 'TeacherLink') { $TeacherLink } else { $Origin }
$loopback = '\A(?<origin>http://(?:127\.0\.0\.1|localhost|\[::1\])(?::(?<port>[0-9]{1,5}))?)/?'
$queryPattern = if ($PSCmdlet.ParameterSetName -eq 'TeacherLink') { '\?(?<query>[^#\s]+)' } else { '' }
$link = [regex]::Match($address.Trim(), ($loopback + $queryPattern + '\z'), 'IgnoreCase')
$port = [int]$link.Groups['port'].Value
if (!$link.Success -or ($link.Groups['port'].Success -and ($port -lt 1 -or $port -gt 65535))) {
    throw '请用 -Origin 指定本机 HTTP 回环地址（如 http://127.0.0.1:8080），或用 -TeacherLink 指定完整的本机教师链接。'
}
$Origin = $link.Groups['origin'].Value
$classroom = [guid]::Empty
if ($PSCmdlet.ParameterSetName -eq 'TeacherLink') {
    $query = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($part in $link.Groups['query'].Value.Split('&')) {
        $pair = $part.Split('=', 2)
        if ($pair.Count -ne 2 -or $pair[0] -cnotin @('user', 'classroom') -or
                !$query.TryAdd($pair[0], [uri]::UnescapeDataString($pair[1]))) {
            throw '请重新复制教师链接，链接需要包含一个 user 和一个 classroom。'
        }
    }
    if ($query['user'] -cne $teacher -or ![guid]::TryParseExact($query['classroom'], 'D', [ref]$classroom) -or
            $classroom -eq [guid]::Empty) {
        throw "请重新复制 user=$teacher 且带有效课堂 UUID 的本机教师链接。"
    }
}

$source = Get-Item -LiteralPath $Pptx -ErrorAction SilentlyContinue
if ($source -isnot [IO.FileInfo] -or $source.Extension -ne '.pptx') {
    throw '请用 -Pptx 指定实际上传的本地 .pptx 文件。如果上传了图表兼容副本，请选择该副本。'
}
$api = "$Origin/api/classroom/v1"

function Invoke-PageImageApi([string]$Path, [string]$Purpose, [string]$Bundle) {
    $request = @{
        Uri = "$api$Path"
        Headers = @{'X-Development-User' = $teacher}
        NoProxy = $true
        MaximumRedirection = 0
        TimeoutSec = 30
    }
    if ($Bundle) {
        $request.Method = 'Post'
        $request.Headers['X-CSRF-Token'] = 'development-placeholder'
        $request.ContentType = 'application/zip'
        $request.InFile = $Bundle
    }
    try { Invoke-RestMethod @request }
    catch {
        $response = $_.Exception.Response
        if (!$response) {
            throw "无法在 $Origin ${Purpose}。请确认本机 Docker 演示已启动、端口正确，再用同一命令重试。$($_.Exception.Message)"
        }
        $status = [int]$response.StatusCode
        $requestIds = $null
        $requestId = if ($response.Headers.TryGetValues('X-Request-ID', [ref]$requestIds)) { $requestIds -join ',' } else { '无' }
        $detail = switch ($status) {
            { $_ -in 401, 403, 404 } { '请核对本机端口、教师身份及课堂或任务 ID，确认教师是该课程的 owner。' }
            409 { '请先确认任务仍为 ready。若该版本已发布不同页图，请在原 Windows 环境用相同字体和原 PPTX 重试，或在 D 页重新导入并使用新任务 ID 发布新版本。' }
            413 { '页图包超出本机服务上传限额。请减少课件页数或简化课件后重新导入。' }
            422 { '请核对上传源文件、课件版本、页序和页图限额，再用 D 页的 ready 任务重试。' }
            default { '请核对本机演示的端口及 API 状态，再用同一命令重试。' }
        }
        throw "${Purpose}失败（HTTP $status，request ID：$requestId）。$detail"
    }
}

$task = Invoke-PageImageApi "/ppt-imports/$TaskId" '读取导入任务'
if ($task.id -cne $TaskId -or !$task.lesson_id) {
    throw '未收到对应的导入任务。请核对本机演示端口和 D 页任务 ID。'
}
if ($task.status -cne 'ready') {
    throw "任务 $TaskId 当前状态为 $($task.status)。请在 D 页刷新，等到「ready · 解析完成」后重试。若任务失败，请处理 D 页的错误后重新导入。"
}
if (!$task.file_id -or !$task.deck_id -or $task.deck_version -lt 1 -or !$task.ppt_page_ids.Count) {
    throw 'ready 任务缺少来源文件、版本或页 ID。请在 D 页重新核对该任务。'
}
if ($classroom -ne [guid]::Empty) {
    $snapshot = Invoke-PageImageApi "/classrooms/$classroom/snapshot" '读取教师课堂快照'
    if ($snapshot.classroom_id -cne $classroom.ToString() -or $snapshot.lesson_id -cne $task.lesson_id) {
        throw '教师链接和 ready 任务对应的课次不同。请从该任务所在课次复制教师链接，或核对 D 页任务 ID。'
    }
}
$fileId = [uri]::EscapeDataString($task.file_id)
$file = Invoke-PageImageApi "/files/$fileId" '读取上传文件元数据'
if ($file.id -cne $task.file_id -or $file.lesson_id -cne $task.lesson_id -or $file.sha256 -cnotmatch '\A[0-9a-f]{64}\z') {
    throw '任务和上传文件元数据不一致。请在 D 页重新核对该 ready 任务。'
}
$python = Get-Item -LiteralPath $PythonPath -ErrorAction SilentlyContinue
if ($python -isnot [IO.FileInfo]) {
    throw '找不到项目 Python。请按 server README 准备 .venv，或用 -PythonPath 指定已安装项目依赖的 python.exe。'
}

$run = [IO.Directory]::CreateTempSubdirectory('cjj-050i-')
try {
    $copy = Join-Path $run.FullName $source.Name
    Copy-Item -LiteralPath $source.FullName -Destination $copy
    if ((Get-Item -LiteralPath $copy).Length -ne $file.size_bytes -or
            (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash.ToLowerInvariant() -cne $file.sha256) {
        throw '本地 PPTX 的大小或 SHA-256 与上传文件不符。请选择 D 页实际上传的同一份 PPTX，包括上传时使用的图表兼容副本。'
    }
    & (Join-Path $PSScriptRoot 'export-page-images.ps1') -Run $run.FullName -Pptx $copy

    $taskPath = Join-Path $run.FullName 'task.json'
    $filePath = Join-Path $run.FullName 'file.json'
    $bundle = Join-Path $run.FullName 'page-images.zip'
    $task | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $taskPath -Encoding utf8
    $file | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $filePath -Encoding utf8
    Push-Location -LiteralPath (Join-Path $PSScriptRoot '../../server')
    try {
        & $python.FullName -B -m scripts.prepare_page_images --pptx $copy `
            --export (Join-Path $run.FullName 'export.json') --frames (Join-Path $run.FullName 'frames') `
            --task $taskPath --file $filePath --out $bundle
        if ($LASTEXITCODE -ne 0) { throw '页图打包失败。请按上方错误检查 PowerPoint 导出的页数、顺序、图像和大小。' }
    } finally { Pop-Location }

    $lessonId = [uri]::EscapeDataString($task.lesson_id)
    $published = Invoke-PageImageApi "/lessons/$lessonId/ppt-imports/$TaskId/page-images" '发布页图' $bundle
    if ($published.import_id -cne $TaskId -or $published.lesson_id -cne $task.lesson_id -or
            $published.deck_id -cne $task.deck_id -or $published.deck_version -ne $task.deck_version -or
            $published.page_count -ne $task.ppt_page_ids.Count -or $published.source_sha256 -cne $file.sha256 -or
            $published.manifest_sha256 -cnotmatch '\A[0-9a-f]{64}\z') {
        throw '发布响应与 ready 任务不一致。请核对本机演示端口和任务，再用同一命令重试。'
    }
    Write-Output "已发布 v$($published.deck_version)，共 $($published.page_count) 页。课次 $($published.lesson_id)，deck $($published.deck_id)，任务 $TaskId。"
    Write-Output "页图清单 SHA-256：$($published.manifest_sha256)"
} finally {
    # Only remove the resolved directory allocated by this invocation.
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/')
    $owned = Get-Item -LiteralPath $run.FullName -Force -ErrorAction SilentlyContinue
    if ($owned) {
        if ($owned.FullName -ne $run.FullName -or $owned.Parent.FullName.TrimEnd('\', '/') -ne $tempRoot -or
                $owned.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw "临时目录路径发生变化，请检查 $($run.FullName)。"
        }
        Remove-Item -LiteralPath $owned.FullName -Recurse -Force
    }
}
