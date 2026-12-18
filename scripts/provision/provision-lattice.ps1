#requires -Version 7.0
<#
.SYNOPSIS
Offline, idempotent NAI Lattice product provisioning from a signed delivery.

.DESCRIPTION
This is the reusable installer contract consumed by a product lifecycle. It
does not activate the host, write active.json, start cloud inference, or
download models. It validates the complete delivery first, then installs the
host payload and signed extension packages into a caller-selected root.

.PARAMETER DeliveryRoot
A dist/<version> directory containing DELIVERY.json, host/, extensions/ and
optional tools/. Nothing is read from the network.

.PARAMETER Root
Product-owned Lattice root. Defaults to %LOCALAPPDATA%\NAI\Lattice.

.PARAMETER ExtensionsRoot
Extension install root. Defaults to <Root>\extensions.

.PARAMETER DryRun
Validate and report the plan without writing.

.PARAMETER Force
Repair the same versions by replacing identical-version package bytes. The
installer refuses different bytes without this switch; see the version
immutability policy.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DeliveryRoot,
    [string]$Root = $(Join-Path $env:LOCALAPPDATA 'NAI\Lattice'),
    [string]$ExtensionsRoot = '',
    [switch]$DryRun,
    [switch]$Force,
    [switch]$SkipHost
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$installer = Join-Path $repoRoot 'scripts\extensions\install-extension.ps1'
$verifier = Join-Path $repoRoot 'scripts\extensions\verify-extension.mjs'
$publicKeyHex = 'c59c5adbfb915787aab05f0363cf1f324c887414daaee6635297aab0f0ef1e47'
$allowedSignerThumbprint = '9C6CBCF11016FD17ABCA7F7816A16E7ECBDE861D'
$expectedSchema = 1
$stateRoot = Join-Path $Root '.provisioning'
$txnRoot = Join-Path $stateRoot 'transactions'
$quarantineRoot = Join-Path $stateRoot 'quarantine'

function Write-JsonAtomic([string]$Path, $Value) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $temporary = "$Path.tmp-$PID"
    $Value | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
    Move-Item -LiteralPath $temporary -Destination $Path -Force
}

function Update-Transaction($Transaction, [string]$Status = 'in-progress') {
    $Transaction.status = $Status
    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($Transaction.PSObject.Properties.Name -contains 'updatedAtUnixMs') {
        $Transaction.updatedAtUnixMs = $stamp
    } else {
        $Transaction | Add-Member -NotePropertyName updatedAtUnixMs -NotePropertyValue $stamp -Force
    }
    Write-JsonAtomic (Join-Path $txnRoot ($Transaction.id + '.json')) $Transaction
}

function Test-ProvisioningOwnerAlive($Owner) {
    if ($null -eq $Owner -or -not $Owner.pid) { return $false }
    $process = Get-Process -Id ([int]$Owner.pid) -ErrorAction SilentlyContinue
    if ($null -eq $process) { return $false }
    if ($Owner.startedAtUtc) {
        try {
            $recorded = [DateTimeOffset]::Parse([string]$Owner.startedAtUtc)
            $actual = [DateTimeOffset]$process.StartTime.ToUniversalTime()
            if ([Math]::Abs(($actual - $recorded).TotalSeconds) -gt 5) { return $false }
        } catch { }
    }
    return $true
}
function Acquire-ProvisioningLock {
    New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
    $lockPath = Join-Path $stateRoot 'provisioning.lock'
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch {
        $owner = $null
        try { $owner = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json } catch { }
        if (Test-ProvisioningOwnerAlive $owner) {
            throw "another provisioning transaction is active (pid $($owner.pid), started $($owner.startedAtUtc))"
        }
        Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
        $stream = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    }
    $owner = [ordered]@{ pid = $PID; startedAtUtc = (Get-Date).ToUniversalTime().ToString('o') }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($owner | ConvertTo-Json -Compress))
    $stream.SetLength(0)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
    return $stream
}

function Release-ProvisioningLock([System.IO.Stream]$Stream) {
    if ($null -ne $Stream) {
        $Stream.Dispose()
    }
    $lockPath = Join-Path $stateRoot 'provisioning.lock'
    if (Test-Path -LiteralPath $lockPath) {
        try {
            $owner = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
            if ([int]$owner.pid -eq $PID) { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
        } catch { }
    }
}
function Recover-IncompleteTransactions([string]$TargetRoot, [string]$TargetExtensionsRoot) {
    $recovered = @()
    if (-not (Test-Path -LiteralPath $txnRoot -PathType Container)) { return $recovered }
    foreach ($file in Get-ChildItem -LiteralPath $txnRoot -Filter '*.json' -File) {
        $transaction = $null
        try { $transaction = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json } catch { continue }
        if ([string]$transaction.status -in @('committed', 'recovered', 'failed')) { continue }
        if ([int]$transaction.ownerPid -ne $PID -and (Test-ProvisioningOwnerAlive $transaction)) {
            # A live process owns this transaction; never remove its targets.
            continue
        }
        $quarantine = Join-Path $quarantineRoot ([string]$transaction.id)
        New-Item -ItemType Directory -Path $quarantine -Force | Out-Null
        foreach ($createdPath in @($transaction.created)) {
            if ([string]::IsNullOrWhiteSpace([string]$createdPath)) { continue }
            if (Test-Path -LiteralPath ([string]$createdPath)) {
                Remove-Item -LiteralPath ([string]$createdPath) -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        if (Test-Path -LiteralPath $TargetExtensionsRoot -PathType Container) {
            Get-ChildItem -LiteralPath $TargetExtensionsRoot -Directory -Filter '.staging-*' -ErrorAction SilentlyContinue |
                ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination (Join-Path $quarantine ('staging-' + $_.Name)) -Force -ErrorAction SilentlyContinue }
            Get-ChildItem -LiteralPath $TargetExtensionsRoot -Directory -Filter '.backup-*' -ErrorAction SilentlyContinue |
                ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination (Join-Path $quarantine ('backup-' + $_.Name)) -Force -ErrorAction SilentlyContinue }
        }
        $transaction.status = 'recovered'
        $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($transaction.PSObject.Properties.Name -contains 'recoveredAtUnixMs') {
            $transaction.recoveredAtUnixMs = $stamp
        } else {
            $transaction | Add-Member -NotePropertyName recoveredAtUnixMs -NotePropertyValue $stamp -Force
        }
        Update-Transaction $transaction 'recovered'
        $recovered += [pscustomobject]@{ id = [string]$transaction.id; status = 'recovered'; quarantine = $quarantine }
    }
    return $recovered
}

function Maybe-Crash([int]$Step) {
    $raw = $env:NAI_PROVISION_TEST_CRASH_AFTER
    if (-not [string]::IsNullOrWhiteSpace($raw) -and [int]$raw -eq $Step) {
        # Hard process termination after the journal was durably updated. This
        # is intentionally not a normal exception path: the next invocation must
        # recover from the persisted transaction.
        [Environment]::Exit(42)
    }
}


if (-not (Test-Path -LiteralPath $DeliveryRoot -PathType Container)) {
    throw "delivery root not found: $DeliveryRoot"
}
$deliveryPath = Join-Path $DeliveryRoot 'DELIVERY.json'
if (-not (Test-Path -LiteralPath $deliveryPath -PathType Leaf)) {
    throw "DELIVERY.json not found: $deliveryPath"
}
$delivery = Get-Content -LiteralPath $deliveryPath -Raw | ConvertFrom-Json
if ([int]$delivery.schema -ne $expectedSchema) {
    throw "unsupported DELIVERY schema: $($delivery.schema)"
}
if ([string]$delivery.product -ne 'NAI-Lattice') {
    throw "unexpected delivery product: $($delivery.product)"
}
$version = [string]$delivery.version
if ($version -notmatch '^[0-9A-Za-z][0-9A-Za-z._-]*$') {
    throw "unsafe delivery version: $version"
}
if ([string]::IsNullOrWhiteSpace($ExtensionsRoot)) {
    $ExtensionsRoot = Join-Path $Root 'extensions'
}

$lockStream = $null
if (-not $DryRun) {
    # The exclusive file handle is the authority for the critical section.
    # PID/start-time metadata only helps recover after process termination.
    $lockStream = Acquire-ProvisioningLock
}
$recovery = if (-not $DryRun) { Recover-IncompleteTransactions $Root $ExtensionsRoot } else { @() }

$hostPath = Join-Path $DeliveryRoot $delivery.host.path
$manifestPath = Join-Path $DeliveryRoot $delivery.host.manifest
foreach ($required in @($hostPath, $manifestPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "delivery host payload is missing: $required"
    }
}
$hostSha = (Get-FileHash -LiteralPath $hostPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hostSha -ne ([string]$delivery.host.sha256).ToLowerInvariant()) {
    throw "host SHA-256 does not match DELIVERY.json"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ([string]$manifest.version -ne $version) {
    throw "host manifest version $($manifest.version) does not match delivery $version"
}
if ([string]$manifest.sha256 -ne $hostSha) {
    throw "host manifest SHA-256 does not match payload"
}
if ([string]$manifest.signature_status -ne 'Signed') {
    throw "host payload is not marked Signed: $($manifest.signature_status)"
}
$authenticode = Get-AuthenticodeSignature -LiteralPath $hostPath
if ($authenticode.Status -ne 'Valid') {
    throw "host Authenticode status is $($authenticode.Status)"
}
if ($authenticode.SignerCertificate.Thumbprint -ne $allowedSignerThumbprint) {
    throw "host signer thumbprint is not the pinned NAI Lattice signer"
}

$plan = [System.Collections.Generic.List[object]]::new()
foreach ($extension in @($delivery.extensions)) {
    $packagePath = Join-Path $DeliveryRoot ([string]$extension.path)
    if (-not (Test-Path -LiteralPath $packagePath -PathType Container)) {
        throw "extension package is missing: $packagePath"
    }
    $manifestFile = Join-Path $packagePath 'module.json'
    if (-not (Test-Path -LiteralPath $manifestFile -PathType Leaf)) {
        throw "extension manifest is missing: $manifestFile"
    }
    $actualManifestSha = (Get-FileHash -LiteralPath $manifestFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualManifestSha -ne ([string]$extension.manifestSha256).ToLowerInvariant()) {
        throw "extension manifest hash does not match DELIVERY.json: $($extension.id)"
    }
    $extensionManifest = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    if ([string]$extensionManifest.id -ne [string]$extension.id -or [string]$extensionManifest.version -ne [string]$extension.version) {
        throw "extension identity mismatch: $($extension.id)"
    }
    if ([string]$extensionManifest.publisher.keyId -ne [string]$extension.publisherKeyId) {
        throw "extension publisher key mismatch: $($extension.id)"
    }
    $minimum = [string]$extensionManifest.minLatticeVersion
    if (-not [string]::IsNullOrWhiteSpace($minimum)) {
        try {
            if ([version]$minimum -gt [version]$version) {
                throw "extension $($extension.id) requires Lattice $minimum, delivery is $version"
            }
        } catch [System.InvalidCastException] {
            throw "extension $($extension.id) has an invalid minLatticeVersion: $minimum"
        }
    }
    if (-not (Test-Path -LiteralPath $verifier -PathType Leaf)) {
        throw "verify-extension.mjs is missing: $verifier"
    }
    & node $verifier --package $packagePath --public-key-hex $publicKeyHex | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "signature or integrity verification failed: $($extension.id) $($extension.version)"
    }
    $targetRoot = Join-Path $ExtensionsRoot ([string]$extension.id)
    $target = Join-Path $targetRoot ([string]$extension.version)
    $plan.Add([pscustomobject]@{
        id = [string]$extension.id
        version = [string]$extension.version
        package = $packagePath
        target = $target
        existed = (Test-Path -LiteralPath $target -PathType Container)
    })
}

$hostTargetDir = Join-Path $Root ("runtime\" + $version)
$hostTarget = Join-Path $hostTargetDir 'nai-fabric-host.exe'
$hostManifestTarget = Join-Path $hostTargetDir 'host-manifest.json'
$hostExisted = Test-Path -LiteralPath $hostTarget -PathType Leaf

if ($DryRun) {
    [pscustomobject]@{
        status = 'planned'
        delivery = $version
        host = [pscustomobject]@{ version = $version; sha256 = $hostSha; target = $hostTarget; existed = $hostExisted }
        extensions = @($plan | Select-Object id, version, target, existed)
    } | ConvertTo-Json -Depth 6
    return
}

$transaction = [pscustomobject]@{
    schema = 1
    id = [guid]::NewGuid().ToString('N')
    product = 'NAI-Lattice'
    version = $version
    delivery = [System.IO.Path]::GetFullPath($DeliveryRoot)
    root = [System.IO.Path]::GetFullPath($Root)
    extensionsRoot = [System.IO.Path]::GetFullPath($ExtensionsRoot)
    status = 'in-progress'
    ownerPid = $PID
    ownerStartedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    createdAtUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    created = @()
    plan = @($plan | Select-Object id, version, target, existed)
    hostTarget = $hostTargetDir
}
New-Item -ItemType Directory -Path $txnRoot -Force | Out-Null
Update-Transaction $transaction

$created = [System.Collections.Generic.List[string]]::new()
try {
    if (-not $SkipHost -and -not $hostExisted) {
        New-Item -ItemType Directory -Path $hostTargetDir -Force | Out-Null
        $created.Add($hostTargetDir)
        $transaction.created = @($created)
        Update-Transaction $transaction
    }
    if (-not $SkipHost) {
        Copy-Item -LiteralPath $hostPath -Destination $hostTarget -Force
        Copy-Item -LiteralPath $manifestPath -Destination $hostManifestTarget -Force
        if ((Get-FileHash -LiteralPath $hostTarget -Algorithm SHA256).Hash.ToLowerInvariant() -ne $hostSha) {
            throw "copied host hash mismatch"
        }
    }
    Maybe-Crash 1

    $results = [System.Collections.Generic.List[object]]::new()
    $step = 1
    foreach ($item in $plan) {
        $payload = @{ Package = $item.package; Root = $ExtensionsRoot }
        if ($Force) { $payload.Force = $true }
        $output = & pwsh -NoProfile -ExecutionPolicy Bypass -File $installer @payload 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "extension install failed: $($item.id) $($item.version): $output"
        }
        if (-not $item.existed) {
            $created.Add($item.target)
            $transaction.created = @($created)
            Update-Transaction $transaction
        }
        $step += 1
        Maybe-Crash $step
        $parsed = $null
        try { $parsed = ($output -join "`n") | ConvertFrom-Json } catch { }
        $results.Add([pscustomobject]@{
            id = $item.id
            version = $item.version
            status = if ($parsed) { [string]$parsed.status } else { 'installed' }
            target = $item.target
        })
    }

    $receipt = [pscustomobject]@{
        schema = 1
        product = 'NAI-Lattice'
        version = $version
        delivery = [System.IO.Path]::GetFullPath($DeliveryRoot)
        root = [System.IO.Path]::GetFullPath($Root)
        extensionsRoot = [System.IO.Path]::GetFullPath($ExtensionsRoot)
        host = [pscustomobject]@{ version = $version; sha256 = $hostSha; target = $hostTarget; existed = $hostExisted; installed = (-not $SkipHost) }
        extensions = @($results)
        recovery = @($recovery)
        installedAtUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    $receiptPath = Join-Path $Root 'provisioning.receipt.json'
    Write-JsonAtomic $receiptPath $receipt
    Update-Transaction $transaction 'committed'
    Remove-Item -LiteralPath (Join-Path $txnRoot ($transaction.id + '.json')) -Force -ErrorAction SilentlyContinue
    Release-ProvisioningLock $lockStream
    $receipt | ConvertTo-Json -Depth 8
} catch {
    foreach ($path in $created) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    Update-Transaction $transaction 'failed'
    Release-ProvisioningLock $lockStream
    throw
}












