# Backward-compatible entrypoint forwarding to package-windows.ps1.
[CmdletBinding()]
param(
    [ValidateSet("x64", "arm64")]
    [string]$Arch = "x64",
    [string]$Version = "",
    [string]$Tag = "",
    [string]$Binary = "",
    [string]$OutDir = "",
    [switch]$DryRun,
    [switch]$SkipInstallerStage
)

& (Join-Path $PSScriptRoot "package-windows.ps1") @PSBoundParameters
exit $LASTEXITCODE
