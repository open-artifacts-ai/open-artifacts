# Run on a clean Windows profile, before the portable build can claim the URL scheme.
$ErrorActionPreference = 'Stop'
$appDir = Join-Path $env:LOCALAPPDATA 'Programs\Open Artifacts'
$exe = Join-Path $appDir 'Open Artifacts.exe'
$uninstaller = Join-Path $appDir 'Uninstall Open Artifacts.exe'
$shortcuts = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Open Artifacts.lnk')
  (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Open Artifacts.lnk')
)
# electron-builder's stable UUID for com.openartifacts.desktop.
$guid = '5ad6e36d-d37f-5262-a8b2-9692c6090369'
$installKey = "HKCU:\Software\$guid"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid"
$protocol = 'HKCU:\Software\Classes\open-artifacts'
$progId = 'com.openartifacts.desktop.document'
$document = "HKCU:\Software\Classes\$progId"
$cache = Join-Path $env:LOCALAPPDATA 'open-artifacts-desktop-updater\installer.exe'

$defaults = @{}
foreach ($ext in 'md', 'markdown', 'html', 'htm', 'pdf', 'csv', 'txt', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg') {
  $key = "HKEY_CURRENT_USER\Software\Classes\.$ext"
  $defaults[$key] = [Microsoft.Win32.Registry]::GetValue($key, '', $null)
}

function Assert-FileAssociations([bool]$installed) {
  foreach ($key in $defaults.Keys) {
    if ([Microsoft.Win32.Registry]::GetValue($key, '', $null) -ne $defaults[$key]) {
      throw "Changed the existing default handler for $key"
    }
    $path = "Registry::$key\OpenWithProgids"
    $registered = (Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path).GetValueNames() -contains $progId)
    if ($registered -ne $installed) { throw "Unexpected Open With registration for $key" }
  }
}

function Assert-CleanProfile {
  foreach ($path in ($shortcuts + @($appDir, $cache, $protocol, $document, $installKey, $uninstallKey))) {
    if (Test-Path -LiteralPath $path) { throw "Expected a clean profile, found $path" }
  }
  Assert-FileAssociations $false
}

function Invoke-Silent([string]$file) {
  Write-Host "Running $file /S"
  # -Wait includes the uninstaller's temporary child process.
  $process = Start-Process -FilePath $file -ArgumentList '/S' -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "$file exited with $($process.ExitCode)" }
}

function Assert-RegistryValue([string]$path, [string]$name, [string]$expected) {
  $actual = (Get-Item -LiteralPath $path).GetValue($name)
  if ($actual -ne $expected) { throw "Expected $path [$name] = '$expected', got '$actual'" }
}

Assert-CleanProfile
node "$PSScriptRoot/desktop-release.mjs" win-x64
if ($LASTEXITCODE -ne 0) { throw 'Invalid installer name or checksum' }
$setup = Get-Item "$PSScriptRoot/../release/win-x64/*-setup.exe"
$version = $setup.Name -replace '^Open-Artifacts-|-win-x64-setup\.exe$', ''
node "$PSScriptRoot/verify-win-resources.mjs" $setup.FullName
if ($LASTEXITCODE -ne 0) { throw 'Invalid installer execution level or product icon' }
$previousExe = $env:OA_DESKTOP_WIN_EXE
try {
  Invoke-Silent $setup.FullName
  if ($env:WIN_SIGN_MODE -in 'azure', 'pfx') {
    $config = Get-Content -Raw -LiteralPath (Join-Path $appDir 'resources/app-update.yml') | ConvertFrom-Json
    $publisher = (Get-AuthenticodeSignature -LiteralPath $exe).SignerCertificate.Subject
    if (!$publisher -or $config.publisherName -ne $publisher -or
        (Get-AuthenticodeSignature -LiteralPath $setup.FullName).SignerCertificate.Subject -ne $publisher) {
      throw 'Updater publisher does not match signed Windows binaries'
    }
    $files = @($uninstaller)
    $payload = @('Open Artifacts.exe')
    if ($env:WIN_SIGN_MODE -eq 'azure') { $payload += 'resources\runtime\node.exe' }
    foreach ($relative in $payload) {
      $staged = Join-Path $setup.DirectoryName "Open Artifacts\$relative"
      $installed = Join-Path $appDir $relative
      if ((Get-FileHash -LiteralPath $staged).Hash -ne (Get-FileHash -LiteralPath $installed).Hash) {
        throw "Installed $relative differs from the signed app"
      }
      $files += $installed
    }
    & "$PSScriptRoot/verify-win-signature.ps1" -Files $files
  }
  foreach ($file in @($setup.FullName, $exe, $uninstaller)) {
    $info = (Get-Item -LiteralPath $file).VersionInfo
    if ($info.ProductName -ne 'Open Artifacts' -or $info.ProductVersion -ne $version -or $info.FileVersion -ne $version) {
      throw "Unexpected version info on $file ($info)"
    }
  }
  node "$PSScriptRoot/verify-win-resources.mjs" $exe $uninstaller
  if ($LASTEXITCODE -ne 0) { throw 'Invalid execution level or product icon' }

  $shell = New-Object -ComObject WScript.Shell
  foreach ($link in $shortcuts) {
    if (!(Test-Path -LiteralPath $link) -or $shell.CreateShortcut($link).TargetPath -ne $exe) {
      throw "Missing or misdirected shortcut $link"
    }
  }
  # Check before Electron calls setAsDefaultProtocolClient on first launch.
  Assert-RegistryValue $protocol '' 'URL:open-artifacts'
  Assert-RegistryValue $protocol 'URL Protocol' ''
  Assert-RegistryValue "$protocol\DefaultIcon" '' ('"{0}",0' -f $exe)
  Assert-RegistryValue "$protocol\shell\open\command" '' ('"{0}" "%1"' -f $exe)
  Assert-RegistryValue "$document\shell\open\command" '' ('"{0}" "%1"' -f $exe)
  Assert-FileAssociations $true
  Assert-RegistryValue $installKey 'InstallLocation' $appDir
  Assert-RegistryValue $uninstallKey 'DisplayName' "Open Artifacts $version"
  Assert-RegistryValue $uninstallKey 'DisplayVersion' $version
  Assert-RegistryValue $uninstallKey 'UninstallString' ('"{0}" /currentuser' -f $uninstaller)
  Assert-RegistryValue $uninstallKey 'QuietUninstallString' ('"{0}" /currentuser /S' -f $uninstaller)

  # Packaged apps ignore dev headless overrides. Reuse the real launch, bundled
  # named-pipe challenge with an empty PATH, and clean process exit assertions.
  $env:OA_DESKTOP_WIN_EXE = $exe
  pnpm --filter @oa/desktop run test:e2e --grep 'Windows packaged'
  if ($LASTEXITCODE -ne 0) { throw 'Installed app smoke failed' }
} finally {
  $env:OA_DESKTOP_WIN_EXE = $previousExe
  if (Test-Path -LiteralPath $uninstaller) { Invoke-Silent $uninstaller }
  Assert-CleanProfile
}
Write-Host "Verified per-user install, launch and uninstall of Open Artifacts $version"
