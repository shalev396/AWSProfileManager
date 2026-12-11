<#
.SYNOPSIS
  Local testing only: signs an MSIX from build-msix.ps1 with a self-signed certificate so it can
  be installed before Store submission. Never upload a package signed this way; the Store signs it.

.EXAMPLE
  powershell -File sign-msix-test.ps1 -Msix out\AWS-Profile-Manager.msix -Publisher "CN=AWSProfileManagerTest"

  -Publisher must equal the Publisher the package was built with. Then, once, in an elevated
  PowerShell: Import-Certificate -FilePath <the .cer printed below> -CertStoreLocation Cert:\LocalMachine\TrustedPeople
  and double-click the .msix. Remove the certificate from Trusted People when you are done.
#>
param(
  [Parameter(Mandatory = $true)] [string] $Msix,
  [Parameter(Mandatory = $true)] [string] $Publisher
)
$ErrorActionPreference = "Stop"

$cert = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $Publisher -and $_.FriendlyName -eq "AWS Profile Manager MSIX test" } | Select-Object -First 1
if (-not $cert) {
  $cert = New-SelfSignedCertificate -Type Custom -Subject $Publisher -KeyUsage DigitalSignature `
    -FriendlyName "AWS Profile Manager MSIX test" -CertStoreLocation Cert:\CurrentUser\My `
    -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3", "2.5.29.19={text}")
}
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\signtool.exe" |
  Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
& $signtool.FullName sign /fd SHA256 /sha1 $cert.Thumbprint $Msix
if ($LASTEXITCODE -ne 0) { throw "signtool failed" }
$cer = [IO.Path]::ChangeExtension($Msix, ".test.cer")
Export-Certificate -Cert $cert -FilePath $cer | Out-Null
Write-Host "Signed $Msix. Trust $cer (Local Machine > Trusted People) once, then install the .msix."
