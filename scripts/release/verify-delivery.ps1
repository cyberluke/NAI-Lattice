#requires -Version 7.0
<#
.SYNOPSIS
  Verify a canonical NAI Lattice delivery before handoff.

.DESCRIPTION
  Checks DELIVERY.json, host/CLI hashes and Authenticode signatures, host
  manifest fields, dashboard bundle seal, signed extensions, capability policy
  examples, and SHA256SUMS. Writes a machine-readable report; exits non-zero on
  any failed gate. It never installs or activates anything.

.EXAMPLE
  pwsh ./scripts/release/verify-delivery.ps1 -DeliveryRoot dist/0.1.13
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$DeliveryRoot,
    [string]$ExpectedSignerThumbprint = '9C6CBCF11016FD17ABCA7F7816A16E7ECBDE861D',
    [string]$PublicKeyHex = 'c59c5adbfb915787aab05f0363cf1f324c887414daaee6635297aab0f0ef1e47',
    [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
$DeliveryRoot = (Resolve-Path -LiteralPath $DeliveryRoot).Path
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$gates = [System.Collections.Generic.List[object]]::new()
$failures = 0

function Gate([string]$name, [bool]$ok, $detail) {
    $script:gates.Add([ordered]@{ gate = $name; ok = $ok; detail = $detail })
    if (-not $ok) { $script:failures += 1 }
    Write-Host ("{0} {1}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), $name)
}
function Sha256([string]$path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
function RepoPath([string]$relative) { Join-Path $DeliveryRoot ($relative -replace '/', '\') }

$deliveryPath = Join-Path $DeliveryRoot 'DELIVERY.json'
Gate 'delivery.exists' (Test-Path -LiteralPath $deliveryPath) $deliveryPath
if (-not (Test-Path -LiteralPath $deliveryPath)) { throw 'DELIVERY.json missing' }
$delivery = Get-Content -LiteralPath $deliveryPath -Raw | ConvertFrom-Json

Gate 'delivery.schema' ([int]$delivery.schema -eq 1) "schema=$($delivery.schema)"
Gate 'delivery.product' ([string]$delivery.product -eq 'NAI-Lattice') "product=$($delivery.product)"
Gate 'delivery.version' ([string]$delivery.version -eq '0.1.14') "version=$($delivery.version)"
Gate 'delivery.protocol' ([int]$delivery.protocol.min -eq 1 -and [int]$delivery.protocol.max -eq 1) "protocol=$($delivery.protocol.min)..$($delivery.protocol.max)"
Gate 'delivery.storage' ([int]$delivery.storageSchema -eq 1) "storage=$($delivery.storageSchema)"

$hostPath = RepoPath $delivery.host.path
$manifestPath = RepoPath $delivery.host.manifest
$hostSha = if (Test-Path -LiteralPath $hostPath) { Sha256 $hostPath } else { '' }
$manifestSha = if (Test-Path -LiteralPath $manifestPath) { Sha256 $manifestPath } else { '' }
Gate 'host.sha256_delivery' ($hostSha -eq ([string]$delivery.host.sha256).ToLowerInvariant()) "file=$hostSha delivery=$($delivery.host.sha256)"
Gate 'host.manifest_sha256_delivery' ($manifestSha -eq ([string]$delivery.host.manifestSha256).ToLowerInvariant()) "file=$manifestSha delivery=$($delivery.host.manifestSha256)"
$hostSig = Get-AuthenticodeSignature -LiteralPath $hostPath
Gate 'host.authenticode' ($hostSig.Status -eq 'Valid') "status=$($hostSig.Status)"
Gate 'host.signer' ($hostSig.SignerCertificate.Thumbprint -eq $ExpectedSignerThumbprint) "signer=$($hostSig.SignerCertificate.Thumbprint)"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
Gate 'manifest.version' ([string]$manifest.version -eq '0.1.14') "version=$($manifest.version)"
Gate 'manifest.host_sha' ([string]$manifest.sha256 -eq $hostSha) "manifest=$($manifest.sha256) file=$hostSha"
Gate 'manifest.protocol' ([int]$manifest.protocol_min -eq 1 -and [int]$manifest.protocol_max -eq 1) "protocol=$($manifest.protocol_min)..$($manifest.protocol_max)"
Gate 'manifest.storage' ([int]$manifest.storage_schema -eq 1) "storage=$($manifest.storage_schema)"
Gate 'manifest.remote_apps' ([string]$manifest.remote_apps -eq 'runtime-policy') "remote_apps=$($manifest.remote_apps)"
Gate 'manifest.capability_policy' ([string]$manifest.capability_policy -eq 'nai.lattice.capability-policy.v1') "policy=$($manifest.capability_policy)"
Gate 'manifest.signer' ([string]$manifest.signer_thumbprint -eq $ExpectedSignerThumbprint) "signer=$($manifest.signer_thumbprint)"

$cliPath = RepoPath $delivery.cli.path
$cliSha = if (Test-Path -LiteralPath $cliPath) { Sha256 $cliPath } else { '' }
Gate 'cli.sha256_delivery' ($cliSha -eq ([string]$delivery.cli.sha256).ToLowerInvariant()) "file=$cliSha delivery=$($delivery.cli.sha256)"
$cliSig = Get-AuthenticodeSignature -LiteralPath $cliPath
Gate 'cli.authenticode' ($cliSig.Status -eq 'Valid') "status=$($cliSig.Status)"
Gate 'cli.signer' ($cliSig.SignerCertificate.Thumbprint -eq $ExpectedSignerThumbprint) "signer=$($cliSig.SignerCertificate.Thumbprint)"

# Dashboard: the delivery copy must be byte-identical to the sealed package
# bundle, and the bundle manifest hash must match DELIVERY.
$dashRoot = RepoPath $delivery.dashboard.path
$dashManifestPath = Join-Path $dashRoot 'bundle-manifest.json'
$dashManifestSha = if (Test-Path -LiteralPath $dashManifestPath) { Sha256 $dashManifestPath } else { '' }
Gate 'dashboard.manifest_sha256_delivery' ($dashManifestSha -eq ([string]$delivery.dashboard.manifestSha256).ToLowerInvariant()) "file=$dashManifestSha delivery=$($delivery.dashboard.manifestSha256)"
$packageDash = Join-Path $repo 'packages\lattice-dashboard\dist'
$dashFilesOk = $true
if (Test-Path -LiteralPath $dashManifestPath) {
    $bundle = Get-Content -LiteralPath $dashManifestPath -Raw | ConvertFrom-Json
    Gate 'dashboard.schema' ([int]$bundle.schema -eq 1) "schema=$($bundle.schema)"
    Gate 'dashboard.version' ([string]$bundle.version -eq [string]$delivery.dashboard.version) "version=$($bundle.version)"
    foreach ($file in $bundle.files) {
        $relative = $file.path -replace '/', '\'
        $deliveryFile = Join-Path $dashRoot $relative
        $packageFile = Join-Path $packageDash $relative
        if (-not (Test-Path -LiteralPath $deliveryFile) -or -not (Test-Path -LiteralPath $packageFile)) {
            $dashFilesOk = $false
            break
        }
        if ((Sha256 $deliveryFile) -ne (Sha256 $packageFile)) {
            $dashFilesOk = $false
            break
        }
    }
}
Gate 'dashboard.files_match_sealed_bundle' $dashFilesOk 'delivery dashboard bytes equal the sealed package bundle'
$verifyManifest = & npm -w lattice-dashboard run verify:manifest 2>&1
$verifyManifestOk = $LASTEXITCODE -eq 0
$blake3Line = ($verifyManifest | Select-String -Pattern 'blake3 ([a-f0-9]{64})' | Select-Object -Last 1)
$bundleBlake3 = if ($blake3Line) { $blake3Line.Matches[0].Groups[1].Value } else { '' }
Gate 'dashboard.bundle_blake3' ($verifyManifestOk -and $bundleBlake3 -eq ([string]$delivery.dashboard.bundleBlake3).ToLowerInvariant()) "verified=$bundleBlake3 delivery=$($delivery.dashboard.bundleBlake3)"

$extensionsOk = $true
foreach ($extension in $delivery.extensions) {
    $packageDir = RepoPath $extension.path
    $manifestFile = Join-Path $packageDir 'module.json'
    if (-not (Test-Path -LiteralPath $manifestFile)) { $extensionsOk = $false; continue }
    if ((Sha256 $manifestFile) -ne ([string]$extension.manifestSha256).ToLowerInvariant()) { $extensionsOk = $false; continue }
    $output = & node (Join-Path $repo 'scripts\extensions\verify-extension.mjs') --package $packageDir --public-key-hex $PublicKeyHex 2>&1
    if ($LASTEXITCODE -ne 0) { $extensionsOk = $false }
}
Gate 'extensions.signature_and_integrity' $extensionsOk "$($delivery.extensions.Count) signed packages"

$policyOk = $true
foreach ($example in @($delivery.policy.examples)) {
    $path = RepoPath $example
    if (-not (Test-Path -LiteralPath $path)) { $policyOk = $false; continue }
    try {
        $policy = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
        if ($policy.schema -ne 'nai.lattice.capability-policy.v1') { $policyOk = $false }
        if ($policy.profile -notin @('standalone', 'nai-os')) { $policyOk = $false }
    } catch { $policyOk = $false }
}
Gate 'policy.examples' $policyOk "schema/profile examples"

$sumsPath = Join-Path $DeliveryRoot 'SHA256SUMS'
$sumsOk = $false
$sumsChecked = 0
if (Test-Path -LiteralPath $sumsPath) {
    $sumsOk = $true
    foreach ($line in Get-Content -LiteralPath $sumsPath) {
        if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { continue }
        $expected = $Matches[1]
        $file = Join-Path $DeliveryRoot ($Matches[2] -replace '/', '\')
        if (-not (Test-Path -LiteralPath $file)) { $sumsOk = $false; continue }
        if ((Sha256 $file) -ne $expected) { $sumsOk = $false }
        $sumsChecked++
    }
}
Gate 'checksums.all_match' $sumsOk "$sumsChecked entries"

$report = [ordered]@{
    schema = 'nai.lattice.delivery-verification.v1'
    verifiedAt = [DateTime]::UtcNow.ToString('o')
    deliveryRoot = $DeliveryRoot
    version = [string]$delivery.version
    hostSha256 = $hostSha
    hostManifestSha256 = $manifestSha
    cliSha256 = $cliSha
    dashboardBundleBlake3 = $bundleBlake3
    extensions = $delivery.extensions.Count
    checksumEntries = $sumsChecked
    gates = $gates
    failures = $failures
}
if ($Out) {
    $parent = Split-Path -Parent $Out
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Out -Encoding utf8NoBOM
}
$report | ConvertTo-Json -Depth 10
if ($failures -gt 0) { exit 2 }

