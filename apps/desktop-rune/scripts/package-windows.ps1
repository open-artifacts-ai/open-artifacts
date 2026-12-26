# Reproducible Windows portable bundle, installer staging & ZIP packager for
# Open Artifacts Desktop (Rune).
# Supports optional Authenticode signing hooks when credentials are configured,
# clean unsigned fallback when absent, and -DryRun validation in CI.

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

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CrateDir = Split-Path -Parent $ScriptDir
$RepoRoot = Split-Path -Parent (Split-Path -Parent $CrateDir)

$AppName = "Open Artifacts"
$AppId = "app.open-artifacts.desktop"
$ExeName = "Open Artifacts.exe"
$UrlScheme = "open-artifacts"
$CargoBinName = "open-artifacts-desktop.exe"

if (-not [string]::IsNullOrWhiteSpace($Tag)) {
    if ($Tag -match '^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-rune|-desktop(?:\.[1-9]\d*)?)?$') {
        $TagVersion = $Matches[1]
    } else {
        throw "Invalid release tag '$Tag' (expected vX.Y.Z, vX.Y.Z-rune, or vX.Y.Z-desktop[.N])"
    }
    if (-not [string]::IsNullOrWhiteSpace($Version) -and $Version -ne $TagVersion) {
        throw "Version '$Version' conflicts with tag '$Tag' (resolved '$TagVersion')"
    }
    $Version = $TagVersion
}

if ([string]::IsNullOrWhiteSpace($Version)) {
    $CargoToml = Get-Content -Raw -LiteralPath (Join-Path $CrateDir "Cargo.toml")
    if ($CargoToml -match '(?m)^version\s*=\s*"((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))"') {
        $Version = $Matches[1]
    }
}
if ($Version -notmatch '^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$') {
    throw "Invalid stable semver version '$Version' (expected X.Y.Z with no prerelease suffix)"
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
$InstallerStageDir = Join-Path $OutDir "$BundleStem-installer"
$ZipName = "$BundleStem.zip"
$ZipPath = Join-Path $OutDir $ZipName

if (Test-Path -LiteralPath $StageDir) {
    Remove-Item -LiteralPath $StageDir -Recurse -Force
}
if (Test-Path -LiteralPath $InstallerStageDir) {
    Remove-Item -LiteralPath $InstallerStageDir -Recurse -Force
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

$IconSource = Join-Path $RepoRoot "apps\desktop\packaging\icons\icon.ico"
if (Test-Path -LiteralPath $IconSource -PathType Leaf) {
    Copy-Item -LiteralPath $IconSource -Destination (Join-Path $StageDir "$AppName.ico") -Force
}

# Optional Authenticode signing hook (clean unsigned fallback when unconfigured).
$Signed = $false
$SignThumbprint = $env:WIN_SIGN_THUMBPRINT
if (-not $DryRun -and -not [string]::IsNullOrWhiteSpace($SignThumbprint)) {
    $SignTool = $env:WIN_SIGNTOOL_PATH
    if ([string]::IsNullOrWhiteSpace($SignTool)) {
        $Found = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($Found) {
            $SignTool = $Found.FullName
        }
    }
    if ([string]::IsNullOrWhiteSpace($SignTool) -or -not (Test-Path -LiteralPath $SignTool -PathType Leaf)) {
        throw "WIN_SIGN_THUMBPRINT is set, but signtool.exe was not found"
    }
    $TimestampUrl = if ([string]::IsNullOrWhiteSpace($env:WIN_TIMESTAMP_URL)) { "http://timestamp.digicert.com" } else { $env:WIN_TIMESTAMP_URL }
    & $SignTool sign /fd SHA256 /sha1 $SignThumbprint /tr $TimestampUrl /td SHA256 $DestExe
    if ($LASTEXITCODE -ne 0) {
        throw "SignTool failed for $DestExe with exit code $LASTEXITCODE"
    }
    $Signed = $true
}

$Manifest = [ordered]@{
    appName    = $AppName
    appId      = $AppId
    executable = $ExeName
    version    = $Version
    platform   = "windows"
    arch       = $Arch
    urlScheme  = $UrlScheme
    shell      = "rune"
    signed     = $Signed
    dryRun     = [bool]$DryRun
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

# Per-user installer helper (installs into %LOCALAPPDATA%\Open Artifacts and registers open-artifacts://).
$InstallScript = @"
# Per-user installer for Open Artifacts Desktop (Rune) $Version ($Arch).
Set-StrictMode -Version Latest
`$ErrorActionPreference = "Stop"

`$SourceDir = Split-Path -Parent `$MyInvocation.MyCommand.Path
`$InstallDir = Join-Path `$env:LOCALAPPDATA "$AppName"
New-Item -ItemType Directory -Path `$InstallDir -Force | Out-Null

Copy-Item -LiteralPath (Join-Path `$SourceDir "$ExeName") -Destination (Join-Path `$InstallDir "$ExeName") -Force
if (Test-Path -LiteralPath (Join-Path `$SourceDir "$AppName.ico")) {
    Copy-Item -LiteralPath (Join-Path `$SourceDir "$AppName.ico") -Destination (Join-Path `$InstallDir "$AppName.ico") -Force
}
Copy-Item -LiteralPath (Join-Path `$SourceDir "bundle-manifest.json") -Destination (Join-Path `$InstallDir "bundle-manifest.json") -Force

`$RegBase = "HKCU:\Software\Classes\$UrlScheme"
New-Item -Path `$RegBase -Force | Out-Null
Set-ItemProperty -Path `$RegBase -Name "(Default)" -Value "URL:$AppName Protocol"
Set-ItemProperty -Path `$RegBase -Name "URL Protocol" -Value ""
`$CmdKey = "`$RegBase\shell\open\command"
New-Item -Path `$CmdKey -Force | Out-Null
Set-ItemProperty -Path `$CmdKey -Name "(Default)" -Value ('"' + (Join-Path `$InstallDir "$ExeName") + '" "%1"')

Write-Output "Installed $AppName $Version to `$InstallDir and registered ${UrlScheme}://"
"@
Set-Content -LiteralPath (Join-Path $StageDir "install-per-user.ps1") -Value $InstallScript -Encoding UTF8

if (-not $SkipInstallerStage) {
    New-Item -ItemType Directory -Path $InstallerStageDir -Force | Out-Null
    Copy-Item -Path (Join-Path $StageDir "*") -Destination $InstallerStageDir -Recurse -Force
    $InstallerManifest = [ordered]@{
        appName       = $AppName
        appId         = $AppId
        version       = $Version
        arch          = $Arch
        installScope  = "per-user"
        installDir    = "%LOCALAPPDATA%\Open Artifacts"
        urlScheme     = $UrlScheme
        installerKind = "portable-and-per-user-script"
        signed        = $Signed
        dryRun        = [bool]$DryRun
    }
    ($InstallerManifest | ConvertTo-Json -Depth 4) + "`n" |
        Set-Content -LiteralPath (Join-Path $InstallerStageDir "installer-manifest.json") -Encoding UTF8
}

Compress-Archive -LiteralPath $StageDir -DestinationPath $ZipPath -Force

$Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $ZipPath).Hash.ToLowerInvariant()
$ShaPath = "$ZipPath.sha256"
Set-Content -LiteralPath $ShaPath -Value "$Hash  $ZipName" -Encoding ASCII

if ($DryRun) {
    Write-Output "Windows dry-run package verified: $ZipPath (sha256: $Hash)"
} else {
    Write-Output "Windows package ready: $ZipPath (sha256: $Hash)"
}
