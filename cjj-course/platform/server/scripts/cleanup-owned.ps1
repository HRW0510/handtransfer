$ErrorActionPreference = 'Stop'
$serverRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runsRoot = [IO.Path]::GetFullPath((Join-Path $serverRoot '.test-runs'))
$pgCtl = Join-Path $serverRoot '.tools/pgsql/bin/pg_ctl.exe'
if (-not (Test-Path -LiteralPath $runsRoot)) { return }
foreach ($entry in Get-ChildItem -LiteralPath $runsRoot -Directory) {
    $target = [IO.Path]::GetFullPath($entry.FullName)
    if ([IO.Path]::GetDirectoryName($target) -ne $runsRoot -or $entry.Name -notmatch '^010c-[0-9a-f]{32}$') {
        throw 'Refusing path outside the owned run naming/boundary'
    }
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing linked run directory' }
    if (-not (Test-Path -LiteralPath (Join-Path $target 'owned-by-010c'))) { throw 'Ownership marker missing' }
    $dataPath = Join-Path $target 'data'
    if (Test-Path -LiteralPath (Join-Path $dataPath 'postmaster.pid')) {
        if (-not (Test-Path -LiteralPath $pgCtl)) { throw 'Need owned pg_ctl before cleaning a possible running instance' }
        & $pgCtl -D $dataPath status *> $null
        if ($LASTEXITCODE -eq 0) {
            & $pgCtl -D $dataPath -m fast -w stop | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Owned cluster failed to stop' }
        } elseif ($LASTEXITCODE -ne 3) { throw 'Cannot determine owned cluster status' }
    }
    # Absolute target and marker verified above; no cross-shell file operations.
    Remove-Item -LiteralPath $target -Recurse -Force
    Write-Output "Cleaned owned run $($entry.Name)"
}
