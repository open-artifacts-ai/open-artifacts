# Reproducible Windows portable bundle & ZIP packager for Open Artifacts Desktop (Rune).
# Supports unsigned dogfood builds (zero secrets required) and -DryRun validation in CI.

[CmdletBinding()]
param(
    [ValidateSet("x64", "arm64")]
    [string]$Arch = "x64",
    [string]$Version = "",
    [string]$Binary = "",
    [string]$OutDir = "",
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CrateDir = Split-Path -Parent $ScriptDir

$AppName = "Open Artifacts"
$AppId = "app.open-artifacts.desktop"
$ExeName = "Open Artifacts.exe"
$UrlScheme = "open-artifacts"
$CargoBinName = "open-artifacts-desktop.exe"

if ([string]::IsNullOrWhiteSpace($Version)) {
    $CargoToml = Get-Content -Raw -LiteralPath (Join-Path $CrateDir "Cargo.toml")
    if ($CargoToml -match '(?m)^version\s*=\s*"(\d+\.\d+\.\d+)"') {
        $Version = $Matches[1]
    }
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Invalid version '$Version' (expected X.Y.Z)"
}

$RustTarget = if ($Arch -eq "arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $CrateDir "target\dist\win-$Arch"
}

if (-not $DryRun) {
    if ([string]::IsNullOrWhiteSpace($Binary)) {
        & cargo build `
            --manifest-path (Join-Path $CrateDir "Cargo.toml") `
            --release `
            --features native-webview `
            --target $RustTarget `
            --bin "open-artifacts-desktop"
        if ($LASTEXITCODE -ne 0) {
            throw "cargo build failed with exit code $LASTEXITCODE"
        }
        $Binary = Join-Path $CrateDir "target\$RustTarget\release\$CargoBinName"
    }
    if (-not (Test-Path -LiteralPath $Binary -PathType Leaf)) {
        throw "Compiled Windows binary not found at $Binary"
    }
}

$BundleStem = "Open-Artifacts-$Version-win-$Arch"
$StageDir = Join-Path $OutDir $BundleStem
$ZipName = "$BundleStem.zip"
$ZipPath = Join-Path $OutDir $ZipName

if (Test-Path -LiteralPath $StageDir) {
    Remove-Item -LiteralPath $StageDir -Recurse -Force
}
if (Test-Path -LiteralPath $ZipPath) {
    Remove-Item -LiteralPath $ZipPath -Force
}
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

$DestExe = Join-Path $StageDir $ExeName
if ($DryRun) {
    Set-Content -LiteralPath $DestExe -Value "Dry-run placeholder for Open Artifacts Desktop ($Version, win-$Arch)" -Encoding UTF8
} else {
    Copy-Item -LiteralPath $Binary -Destination $DestExe -Force
}

$Manifest = [ordered]@{
    appName   = $AppName
    appId     = $AppId
    version   = $Version
    platform  = "windows"
    arch      = $Arch
    urlScheme = $UrlScheme
    shell     = "rune"
    signed    = $false
    dryRun    = [bool]$DryRun
}
$ManifestPath = Join-Path $StageDir "bundle-manifest.json"
($Manifest | ConvertTo-Json -Depth 4) + "`n" | Set-Content -LiteralPath $ManifestPath -Encoding UTF8

# Per-user HKCU URL protocol registration template (requires no administrator elevation).
# Emit REG_EXPAND_SZ (`hex(2):...`, UTF-16LE NUL-terminated) so Windows Shell expands %LOCALAPPDATA%.
$CommandTemplate = "`"%LOCALAPPDATA%\Open Artifacts\$ExeName`" `"%1`""
$CommandBytes = [System.Text.Encoding]::Unicode.GetBytes($CommandTemplate + "`0")
$CommandHex = ($CommandBytes | ForEach-Object { "{0:x2}" -f $_ }) -join ","
$ProtocolReg = @"
Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\Software\Classes\$UrlScheme]
@="URL:$AppName Protocol"
"URL Protocol"=""

[HKEY_CURRENT_USER\Software\Classes\$UrlScheme\shell\open\command]
@=hex(2):$CommandHex
"@
Set-Content -LiteralPath (Join-Path $StageDir "register-protocol.reg") -Value $ProtocolReg -Encoding UTF8

Compress-Archive -LiteralPath $StageDir -DestinationPath $ZipPath -Force

$Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $ZipPath).Hash.ToLowerInvariant()
$ShaPath = "$ZipPath.sha256"
Set-Content -LiteralPath $ShaPath -Value "$Hash  $ZipName" -Encoding ASCII

if ($DryRun) {
    Write-Output "Windows dry-run package verified: $ZipPath (sha256: $Hash)"
} else {
    Write-Output "Windows package ready: $ZipPath (sha256: $Hash)"
}
