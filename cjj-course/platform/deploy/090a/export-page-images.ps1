#requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Pptx
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw '页图导出需要在安装了桌面版 Microsoft PowerPoint 的 Windows 上执行。' }
$root = (Resolve-Path -LiteralPath $Run).Path
$source = (Resolve-Path -LiteralPath $Pptx).Path
$output = Join-Path $root 'frames'
$hash = (Get-FileHash -LiteralPath $source).Hash

$clock = [Diagnostics.Stopwatch]::StartNew()
$app = $presentations = $deck = $slides = $slide = $pageSetup = $null
$ownsApp = $false
$rows = @()
$mutex = [Threading.Mutex]::new($false, 'Local\CjjCoursePowerPointExport')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw '另一个课件页图导出正在运行。请等待该命令结束后重试。' }
    if (Get-Process POWERPNT -ErrorAction SilentlyContinue) {
        throw 'PowerPoint 正在运行。请先保存并退出 PowerPoint，再执行本命令。'
    }
    New-Item -ItemType Directory -Path $output | Out-Null
    try { $app = New-Object -ComObject PowerPoint.Application }
    catch { throw "无法启动 PowerPoint。请安装或修复桌面版 Microsoft PowerPoint，并在当前 Windows 用户下手动打开一次。$($_.Exception.Message)" }
    $presentations = $app.Presentations
    if ($presentations.Count -ne 0) {
        throw 'PowerPoint 已打开演示文稿。请保存并退出 PowerPoint，再执行本命令。'
    }
    $ownsApp = $true
    # ReadOnly, Untitled, WithWindow
    try { $deck = $presentations.Open($source, -1, 0, 0) }
    catch { throw "PowerPoint 无法打开此 PPTX。请确认原文件能在本机正常打开，并关闭 PowerPoint 后重试。$($_.Exception.Message)" }
    $openMs = $clock.ElapsedMilliseconds
    $version = $app.Version
    $slides = $deck.Slides
    $pageSetup = $deck.PageSetup
    if ($slides.Count -lt 1 -or $slides.Count -gt 100) { throw 'PPTX 需要包含 1 到 100 张幻灯片。' }
    $scale = 1600 / [Math]::Max($pageSetup.SlideWidth, $pageSetup.SlideHeight)
    $width = [int][Math]::Round($pageSetup.SlideWidth * $scale)
    $height = [int][Math]::Round($pageSetup.SlideHeight * $scale)
    for ($i = 1; $i -le $slides.Count; $i++) {
        $slide = $slides.Item($i)
        $file = Join-Path $output "slide-$i.png"
        $started = $clock.ElapsedMilliseconds
        $slide.Export($file, 'PNG', $width, $height)
        $elapsed = $clock.ElapsedMilliseconds - $started
        $png = [IO.File]::ReadAllBytes($file)
        $actualWidth = [int]::Parse([Convert]::ToHexString($png[16..19]), [Globalization.NumberStyles]::HexNumber)
        $actualHeight = [int]::Parse([Convert]::ToHexString($png[20..23]), [Globalization.NumberStyles]::HexNumber)
        if ($actualWidth -ne $width -or $actualHeight -ne $height) { throw "PowerPoint 导出的第 ${i} 页尺寸与预期不符。" }
        $rows += [ordered]@{
            page_number = $i
            powerpoint_slide_id = $slide.SlideID
            file = "slide-$i.png"
            width = $actualWidth
            height = $actualHeight
            export_ms = $elapsed
            bytes = $png.Length
            sha256 = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
        }
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($slide)
        $slide = $null
    }
    $totalMs = $clock.ElapsedMilliseconds
} finally {
    try {
        if ($deck) {
            try { $deck.Close() }
            catch { Write-Warning "无法关闭本次导出的临时演示文稿。$($_.Exception.Message)" }
        }
        if ($ownsApp -and $presentations.Count -eq 0) {
            try { $app.Quit() }
            catch { Write-Warning "无法退出本次启动的 PowerPoint。$($_.Exception.Message)" }
        }
    } finally {
        foreach ($item in $slide, $pageSetup, $slides, $deck, $presentations, $app) {
            if ($null -ne $item) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($item) }
        }
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
if ($hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'PPTX 在导出期间发生了变化。请使用上传时的文件重试。' }

[ordered]@{
    powerpoint_version = $version
    source_sha256 = $hash.ToLowerInvariant()
    source_bytes = (Get-Item -LiteralPath $source).Length
    launch_and_open_ms = $openMs
    through_last_export_ms = $totalMs
    png_bytes = ($rows | Measure-Object -Property { $_.bytes } -Sum).Sum
    pages = $rows
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 -LiteralPath (Join-Path $root 'export.json')
