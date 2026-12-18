param([Parameter(Mandatory)][string[]]$Files)

$ErrorActionPreference = 'Stop'
if ($env:WIN_SIGN_MODE -notin 'azure', 'pfx') { throw 'Expected a Windows signing mode' }
if (!$env:WIN_SIGNTOOL_PATH) { throw 'Missing Windows SDK SignTool' }

foreach ($file in $Files) {
  & $env:WIN_SIGNTOOL_PATH verify /pa /v $file
  if ($LASTEXITCODE -ne 0) { throw "SignTool verification failed for $file" }
  $sig = Get-AuthenticodeSignature -LiteralPath $file
  if ($sig.Status -ne 'Valid' -or !$sig.SignerCertificate -or !$sig.TimeStamperCertificate) {
    throw "Invalid Authenticode signature or missing timestamp on $file"
  }
  if ($env:WIN_SIGN_MODE -eq 'pfx') {
    if (!$env:WIN_SIGN_THUMBPRINT -or $sig.SignerCertificate.Thumbprint -ne $env:WIN_SIGN_THUMBPRINT) {
      throw "Unexpected PFX signer on $file"
    }
  } elseif ($sig.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Leo Urbina Consulting LLC') {
    # Azure rotates short-lived certificates. Check the organization, not the thumbprint.
    throw "Unexpected Azure publisher on $file"
  }
}
