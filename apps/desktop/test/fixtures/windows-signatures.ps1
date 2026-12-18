# Exercise the release verifier without real keys or a Windows certificate store.
$ErrorActionPreference = 'Stop'
$verify = Join-Path $PSScriptRoot '../../scripts/verify-win-signature.ps1'
$env:WIN_SIGNTOOL_PATH = 'Test-SignTool'
$env:WIN_SIGN_THUMBPRINT = 'legacy'
$env:WIN_SIGN_MODE = 'azure'
$app = 'Open Artifacts.exe'
$setup = 'Desktop-setup.exe'
$checked = [Collections.Generic.List[string]]::new()

function Test-SignTool {
  if ($args.Count -ne 4 -or ($args[0..2] -join ' ') -ne 'verify /pa /v') {
    throw 'Unexpected SignTool arguments'
  }
  $checked.Add($args[3])
  $global:LASTEXITCODE = $toolExit
}

function Get-AuthenticodeSignature([string]$LiteralPath) {
  if ($LiteralPath -ne $checked[-1]) { throw 'Signature checks targeted different files' }
  $cert = [pscustomobject]@{ Thumbprint = $thumbprint; Publisher = $publisher }
  $cert | Add-Member ScriptMethod GetNameInfo { $this.Publisher }
  return [pscustomobject]@{
    Status = $status
    SignerCertificate = $cert
    TimeStamperCertificate = $timestamp
  }
}

function Assert-Rejected([string]$message) {
  try { & $verify -Files $app }
  catch {
    if ($_.Exception.Message -notmatch $message) { throw }
    return
  }
  throw "Expected failure matching $message"
}

$toolExit = 0
$status = 'Valid'
$timestamp = 'timestamp'
$publisher = 'Leo Urbina Consulting LLC'
$thumbprint = 'rotating'
& $verify -Files $app, $setup
if (($checked -join '|') -ne "$app|$setup") { throw 'Missing app or installer verification' }
$toolExit = 1
Assert-Rejected 'SignTool verification failed'
$toolExit = 0
$status = 'HashMismatch'
Assert-Rejected 'Invalid Authenticode'
$status = 'Valid'
$timestamp = $null
Assert-Rejected 'missing timestamp'
$timestamp = 'timestamp'
$publisher = 'Unrelated publisher'
Assert-Rejected 'Unexpected Azure publisher'
$env:WIN_SIGN_MODE = 'pfx'
Assert-Rejected 'Unexpected PFX signer'
$thumbprint = 'legacy'
& $verify -Files $app, $setup
$env:WIN_SIGN_MODE = 'none'
Assert-Rejected 'Expected a Windows signing mode'
