#Requires -Version 7.0
<#
.SYNOPSIS
  Create the signed-host manifest consumed by the independent host updater.

.DESCRIPTION
  Run AFTER `sign-release.ps1`, because signing changes the executable bytes.
  The manifest pins the signed SHA-256, protocol/storage range, dashboard
  bundle seal and Authenticode signer. `r2-release.ps1` refuses a host feed
  whose manifest is unsigned, has a mismatched SHA, or names another signer.

.EXAMPLE
  ./scripts/release/create-host-manifest.ps1 `
    -Version 0.1.5 `
    -Exe target/release/nai-fabric-host.exe `
    -Out dist/0.1.5/host/host-manifest.json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$DashboardManifest = 'packages/lattice-dashboard/dist/bundle-manifest.json',
    [string]$Pfx = '.cert/NAILattice.pfx',
    [string]$PasswordFile = '.cert/NAILattice.pfx.pwd',
    [string]$ExpectedThumbprint = '9C6CBCF11016FD17ABCA7F7816A16E7ECBDE861D',
    [string]$Git = '',
    [string]$Source = 'NAI-Lattice',
    [int]$ProtocolMin = 1,
    [int]$ProtocolMax = 1,
    [int]$StorageSchema = 1,
    [ValidateSet('', 'enabled', 'disabled', 'runtime-policy')]
    [string]$RemoteApps = '',
    [string]$Target = 'x86_64-pc-windows-msvc'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
function Resolve-RepoPath([string]$Path) {
    if ([IO.Path]::IsPathRooted($Path)) { return $Path }
    return [IO.Path]::GetFullPath((Join-Path $repoRoot $Path))
}

$exePath = Resolve-RepoPath $Exe
$outPath = Resolve-RepoPath $Out
$dashboardPath = Resolve-RepoPath $DashboardManifest
$pfxPath = Resolve-RepoPath $Pfx
$passwordPath = Resolve-RepoPath $PasswordFile
foreach ($required in @($exePath, $dashboardPath, $pfxPath, $passwordPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "required file not found: $required"
    }
}

$signature = Get-AuthenticodeSignature -LiteralPath $exePath
if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
    throw "host is not Authenticode-signed/valid: $($signature.Status) $($signature.StatusMessage)"
}
if ($ExpectedThumbprint -and $signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
    throw "host signer $($signature.SignerCertificate.Thumbprint) does not match expected $ExpectedThumbprint"
}
$pfxPassword = (Get-Content -LiteralPath $passwordPath -Raw).TrimEnd()
$pfxSecure = ConvertTo-SecureString -String $pfxPassword -AsPlainText -Force
$pfxCert = Get-PfxCertificate -FilePath $pfxPath -Password $pfxSecure
if ($pfxCert.Thumbprint -ne $signature.SignerCertificate.Thumbprint) {
    throw "PFX signer $($pfxCert.Thumbprint) does not match the signed host"
}

$dashboard = Get-Content -LiteralPath $dashboardPath -Raw | ConvertFrom-Json
$dashboardVersion = [string]$dashboard.version
$bundleHash = (& npm run verify:manifest -w lattice-dashboard 2>&1 | Select-String -Pattern 'blake3[= ]+([a-f0-9]{64})' | Select-Object -Last 1)
if ($null -eq $bundleHash) {
    throw 'could not read the dashboard bundle seal from verify:manifest'
}
$bundleBlake3 = $bundleHash.Matches[0].Groups[1].Value
if ($null -ne $dashboard.files) {
    $bundleManifestSha = (Get-FileHash -LiteralPath $dashboardPath -Algorithm SHA256).Hash.ToLowerInvariant()
} else {
    throw 'dashboard bundle manifest is invalid'
}

if (-not $Git) {
    $Git = (& git -C $repoRoot rev-parse --short HEAD).Trim()
}
$sha256 = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
$manifest = [ordered]@{
    version                = $Version.Trim().TrimStart('v')
    protocol_min           = $ProtocolMin
    protocol_max           = $ProtocolMax
    storage_schema         = $StorageSchema
    target                 = $Target
    sha256                 = $sha256
    built_at_unix_ms       = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    source                 = $Source
    git                    = $Git
    dashboard_version      = $dashboardVersion
    dashboard_bundle_blake3 = $bundleBlake3
    dashboard_manifest_sha256 = $bundleManifestSha
    signature_status       = 'Signed'
    signer_subject         = [string]$signature.SignerCertificate.Subject
    signer_thumbprint      = [string]$signature.SignerCertificate.Thumbprint
}
if ($RemoteApps) {
    # Manifest-bound runtime policy consumed by the NAI OS supervisor and host
    # updater. runtime-policy means: compile the FINOS capability in, but
    # enable remote embedding only through a validated capability policy.
    $manifest['remote_apps'] = $RemoteApps
}
# The capability policy is explicit and fail-closed for every ordinary build.
# A product may carry its own policy path/profile; the host never enables
# remote embedding from the manifest value alone.
$manifest['capability_policy'] = 'nai.lattice.capability-policy.v1'
$manifest['capability_default_profile'] = 'restricted'
$manifest['capability_profiles'] = @('standalone', 'nai-os')

$outDir = Split-Path -Parent $outPath
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $outPath -Encoding utf8
Write-Host "host-manifest -> $outPath"
$manifest | ConvertTo-Json -Depth 5

