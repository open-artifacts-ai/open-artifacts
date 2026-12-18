param([Parameter(Mandatory)][string]$File)

$ErrorActionPreference = 'Stop'
if ($env:WIN_SIGN_MODE -ne 'azure' -or $File -notlike '*-setup.__uninstaller.exe') {
  throw 'Expected the Azure NSIS uninstaller signing hook'
}

# Reuse the module installed by the pinned azure/artifact-signing-action v2.0.0
# for the app. Only the Azure CLI session from azure/login may authenticate.
Import-Module ArtifactSigning -RequiredVersion 0.1.8
$options = @{
  Endpoint = $env:AZURE_SIGNING_ENDPOINT
  CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
  CertificateProfileName = $env:AZURE_CERT_PROFILE
  Files = $File
  FileDigest = 'SHA256'
  TimestampRfc3161 = 'http://timestamp.acs.microsoft.com'
  TimestampDigest = 'SHA256'
  ExcludeEnvironmentCredential = $true
  ExcludeWorkloadIdentityCredential = $true
  ExcludeManagedIdentityCredential = $true
  ExcludeSharedTokenCacheCredential = $true
  ExcludeVisualStudioCredential = $true
  ExcludeVisualStudioCodeCredential = $true
  ExcludeAzurePowerShellCredential = $true
  ExcludeAzureDeveloperCliCredential = $true
  ExcludeInteractiveBrowserCredential = $true
}
Invoke-ArtifactSigning @options
& "$PSScriptRoot/verify-win-signature.ps1" -Files $File
