<#
.SYNOPSIS
  Packages the Store build (`tauri build --no-bundle --features store`) as an UNSIGNED .msix for
  Microsoft Store submission. The Store signs the package; to install it locally first, see
  sign-msix-test.ps1.

.EXAMPLE
  powershell -File build-msix.ps1 -Exe ..\..\target\release\aws-profile-manager.exe -Version 2.0.0 -OutDir out

  Identity values (Partner Center → the app → Product identity) come from the parameters or the
  MSIX_IDENTITY_NAME / MSIX_PUBLISHER / MSIX_PUBLISHER_DISPLAY_NAME environment variables. Without
  them a test identity is used, which the Store rejects.
#>
param(
  [Parameter(Mandatory = $true)] [string] $Exe,
  [Parameter(Mandatory = $true)] [string] $Version,
  [string] $OutDir = "msix-out",
  [string] $IdentityName = $env:MSIX_IDENTITY_NAME,
  [string] $Publisher = $env:MSIX_PUBLISHER,
  [string] $PublisherDisplayName = $env:MSIX_PUBLISHER_DISPLAY_NAME
)
$ErrorActionPreference = "Stop"

if (-not $IdentityName) { $IdentityName = "AWSProfileManager.Test"; Write-Warning "MSIX_IDENTITY_NAME not set: using a test identity" }
if (-not $Publisher) { $Publisher = "CN=AWSProfileManagerTest"; Write-Warning "MSIX_PUBLISHER not set: using a test publisher" }
if (-not $PublisherDisplayName) { $PublisherDisplayName = "AWS Profile Manager (test)" }
# The Store requires a four-part version whose last part is 0.
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must look like 2.0.0, got '$Version'" }
$msixVersion = "$Version.0"

$OutDir = [IO.Path]::GetFullPath($OutDir)
$stage = Join-Path $OutDir "stage"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force (Join-Path $stage "Assets") | Out-Null
Copy-Item $Exe (Join-Path $stage "aws-profile-manager.exe")

# Tile, taskbar and Store logos, drawn from the app icon at the sizes the manifest names.
# Square44x44Logo.targetsize-* are the taskbar / Start / tray-overflow sizes; "altform-unplated"
# is the variant without a tile plate that the taskbar prefers.
Add-Type -AssemblyName System.Drawing
$icon = [System.Drawing.Image]::FromFile((Resolve-Path (Join-Path $PSScriptRoot "..\..\icons\icon.png")))
function New-Asset([string] $name, [int] $w, [int] $h, [double] $fill = 1.0) {
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $side = [int][Math]::Round([Math]::Min($w, $h) * $fill)
  $g.DrawImage($icon, [int](($w - $side) / 2), [int](($h - $side) / 2), $side, $side)
  $g.Dispose()
  $bmp.Save((Join-Path $stage "Assets\$name"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
New-Asset "StoreLogo.png" 50 50
New-Asset "Square44x44Logo.png" 44 44
foreach ($s in 16, 24, 32, 48, 256) {
  New-Asset "Square44x44Logo.targetsize-$s.png" $s $s
  New-Asset "Square44x44Logo.targetsize-${s}_altform-unplated.png" $s $s
}
New-Asset "Square71x71Logo.png" 71 71 0.8
New-Asset "Square150x150Logo.png" 150 150 0.66
New-Asset "Wide310x150Logo.png" 310 150 0.66
New-Asset "SplashScreen.png" 620 300 0.66
$icon.Dispose()

$esc = { param($v) [Security.SecurityElement]::Escape($v) }
$manifest = (Get-Content -Raw (Join-Path $PSScriptRoot "AppxManifest.xml")).
  Replace("{{IDENTITY_NAME}}", (& $esc $IdentityName)).
  Replace("{{PUBLISHER}}", (& $esc $Publisher)).
  Replace("{{PUBLISHER_DISPLAY_NAME}}", (& $esc $PublisherDisplayName)).
  Replace("{{VERSION}}", $msixVersion)
[IO.File]::WriteAllText((Join-Path $stage "AppxManifest.xml"), $manifest, (New-Object Text.UTF8Encoding $false))

# Newest Windows SDK tools.
$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\makeappx.exe" |
  Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
if (-not $makeappx) { throw "Windows SDK (makeappx.exe) not found" }
$bin = $makeappx.DirectoryName

function Invoke-Tool([string] $exe, [string[]] $toolArgs) {
  & (Join-Path $bin $exe) @toolArgs
  if ($LASTEXITCODE -ne 0) { throw "$exe failed with exit code $LASTEXITCODE" }
}
# resources.pri lets Windows pick the scaled / target-size logo variants.
$priConfig = Join-Path $OutDir "priconfig.xml"
Invoke-Tool "makepri.exe" @("createconfig", "/cf", $priConfig, "/dq", "en-US", "/o")
Invoke-Tool "makepri.exe" @("new", "/pr", $stage, "/cf", $priConfig, "/mn", (Join-Path $stage "AppxManifest.xml"), "/of", (Join-Path $stage "resources.pri"), "/o")
$msix = Join-Path $OutDir "AWS-Profile-Manager.msix"
Invoke-Tool "makeappx.exe" @("pack", "/d", $stage, "/p", $msix, "/o")
Write-Host "Unsigned MSIX: $msix (identity $IdentityName, version $msixVersion)"
