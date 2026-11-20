#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$TeacherLink,
    [ValidateRange(0, 2147483647)]
    [int]$Device,
    [string]$WavPath,
    [switch]$ListDevices,
    [ValidateRange(1, 2147483647)]
    [int]$Seconds = 140,
    [ValidateRange(1, 20)]
    [double]$Gain = 1,
    [string]$PythonPath,
    [string]$ModelDir
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ([Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
}
$teacher = 'teacher-010c'
$spike = Join-Path $PSScriptRoot '../../server/spikes/local_stt_060a'
$hasDevice = $PSBoundParameters.ContainsKey('Device')
$hasWav = $PSBoundParameters.ContainsKey('WavPath')

try {
    if (([int]$ListDevices.IsPresent + [int]$hasDevice + [int]$hasWav) -ne 1) {
        throw '请选择一种方式：先用 -ListDevices 查看输入设备，再用 -Device 指定已授权的设备编号，或用 -WavPath 回放。'
    }
    if (!$hasDevice -and ($PSBoundParameters.ContainsKey('Seconds') -or $PSBoundParameters.ContainsKey('Gain'))) {
        throw '-Seconds 和 -Gain 只用于 -Device 模式。'
    }
    if (!$ListDevices) {
        $link = [regex]::Match(([string]$TeacherLink).Trim(), '\Ahttp://(?<host>127\.0\.0\.1|localhost|\[::1\])(?::(?<port>[0-9]{1,5}))?/?\?(?<query>[^#\s]+)\z', 'IgnoreCase')
        $port = [int]$link.Groups['port'].Value
        if (!$link.Success -or ($link.Groups['port'].Success -and ($port -lt 1 -or $port -gt 65535))) {
            throw '请从当前课堂的教师页地址栏复制完整的本机 HTTP 链接，保留端口、user 和 classroom 参数。'
        }
        $query = [System.Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
        foreach ($part in $link.Groups['query'].Value.Split('&')) {
            $pair = $part.Split('=', 2)
            if ($pair.Count -ne 2 -or $pair[0] -cnotin @('user', 'classroom') -or
                    !$query.TryAdd($pair[0], [uri]::UnescapeDataString($pair[1]))) {
                throw '教师链接必须明确包含一个 user 和一个 classroom。请重新复制教师页地址。'
            }
        }
        if ($query['user'] -cne $teacher) {
            throw "请使用 user=$teacher 的本机教师链接。"
        }
        $classroom = [guid]::Empty
        if (![guid]::TryParseExact($query['classroom'], 'D', [ref]$classroom) -or $classroom -eq [guid]::Empty) {
            throw '课堂 UUID 缺失或无效。请重新复制当前课堂的教师页地址。'
        }
        $origin = "http://$($link.Groups['host'].Value.ToLowerInvariant())"
        if ($link.Groups['port'].Success) {
            $origin += ":${port}"
        }

        try {
            $snapshot = Invoke-RestMethod "$origin/api/classroom/v1/classrooms/$classroom/snapshot" `
                -Headers @{'X-Development-User' = $teacher} -NoProxy -MaximumRedirection 0 -TimeoutSec 5
        } catch {
            $httpStatus = [int]$_.Exception.Response.StatusCode
            switch ($httpStatus) {
                401 { throw '开发身份未通过。请检查本机 Docker 演示是否已就绪并重取教师链接。' }
                403 { throw '该教师身份无权查看此课堂。请打开自己的课堂并重新复制教师链接。' }
                404 { throw '未找到该课堂。请核对教师链接中的端口和课堂 UUID。' }
                default { throw "无法读取 $origin 的课堂快照。请检查 Docker 演示是否已启动、端口是否正确。$($_.Exception.Message)" }
            }
        }
        if ($snapshot.classroom_id -cne $classroom.ToString()) {
            throw '快照未返回链接所指的课堂。请从当前课堂重新复制教师链接。'
        }
        switch -CaseSensitive ($snapshot.status) {
            'live' {}
            'not_started' { throw '课堂尚未开始。请在教师页点击「开始课堂」后重试。' }
            'ended' { throw '课堂已结束。请打开并开始新的课堂，再使用新教师链接。' }
            default { throw '快照返回了未知课堂状态。请核对本机演示和教师链接。' }
        }
    }

    $work = Join-Path ([IO.Path]::GetTempPath()) 'cjj-local-stt-060a'
    if (!$PythonPath) {
        $PythonPath = Join-Path $work 'venv/Scripts/python.exe'
    }
    if (!(Test-Path -LiteralPath $PythonPath -PathType Leaf)) {
        throw "找不到 060A Python：$PythonPath。请准备 060A 环境，或用 -PythonPath 指定 python.exe。"
    }
    $PythonPath = (Resolve-Path -LiteralPath $PythonPath).Path
    if ($ListDevices) {
        & $PythonPath -B (Join-Path $spike 'local_stt.py') --list-devices
        exit $LASTEXITCODE
    }

    if (!$ModelDir) { $ModelDir = $env:STT_060A_MODEL_DIR }
    if (!$ModelDir) {
        $ModelDir = Join-Path $work 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mirror'
    }
    if (!(Test-Path -LiteralPath $ModelDir -PathType Container)) {
        throw "找不到 060A 模型目录：$ModelDir。请用 -ModelDir 指定已安装的模型。"
    }
    $sttArgs = @('--model-dir', (Resolve-Path -LiteralPath $ModelDir).Path)
    if ($hasWav) {
        if (!(Test-Path -LiteralPath $WavPath -PathType Leaf)) {
            throw "找不到 WAV：$WavPath。请指定单声道 16 位 PCM WAV 文件。"
        }
        $sttArgs += '--wav', (Resolve-Path -LiteralPath $WavPath).Path
    } else {
        $sttArgs += '--device', $Device, '--seconds', $Seconds, '--gain', $Gain.ToString([Globalization.CultureInfo]::InvariantCulture)
    }

    Write-Host "课堂授课中，启动字幕 $origin / $classroom"
    $completed = $false
    $launchError = $false
    try {
        & $PythonPath -B (Join-Path $spike 'relay_to_classroom.py') --base-url $origin --classroom $classroom -- @sttArgs
        $result = $LASTEXITCODE
        $completed = $true
    } catch {
        $launchError = $true
        throw
    } finally {
        # A cancelled PowerShell pipeline can discard the script's exit statement.
        if (!$completed -and !$launchError) {
            [Console]::Error.WriteLine('字幕已中断。请在学生端核对最后收到的字幕。')
            $global:LASTEXITCODE = 130
            $commandLine = [Environment]::GetCommandLineArgs()
            $fileIndex = [array]::IndexOf($commandLine, '-File')
            if ($fileIndex -ge 1 -and $fileIndex + 1 -lt $commandLine.Length -and
                    [IO.Path]::GetFullPath($commandLine[$fileIndex + 1]) -eq $PSCommandPath) {
                [Environment]::Exit(130)
            }
        }
    }
    switch ($result) {
        0 { Write-Host '字幕进程已正常结束。请在学生端核对末段，再结束课堂。' }
        130 { [Console]::Error.WriteLine('字幕已中断。请在学生端核对最后收到的字幕。') }
        default { [Console]::Error.WriteLine("字幕失败（退出码 $result）。请查看上方识别或 relay 错误。") }
    }
    exit $result
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
