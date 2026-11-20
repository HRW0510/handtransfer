param([Parameter(Mandatory)][string]$Run, [string]$Pptx)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Run).Path
if (!$Pptx) { $Pptx = Join-Path $root 'fixture.pptx' }
& (Join-Path $PSScriptRoot '../../../deploy/090a/export-page-images.ps1') -Run $root -Pptx $Pptx
