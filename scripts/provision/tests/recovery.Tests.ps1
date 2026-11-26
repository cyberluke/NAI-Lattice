#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$DeliveryRoot = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'dist\0.1.6')
)

$ErrorActionPreference = 'Stop'
$script = Join-Path (Split-Path -Parent $PSScriptRoot) 'provision-lattice.ps1'
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { throw "provisioner not found: $script" }
if (-not (Test-Path -LiteralPath (Join-Path $DeliveryRoot 'DELIVERY.json') -PathType Leaf)) { throw "delivery not found: $DeliveryRoot" }

$temp = Join-Path $env:TEMP ('nai-provision-test-' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $temp 'lattice'
$preexisting = Join-Path $root 'extensions\nai.sample.runtime-pulse\0.9.0'
New-Item -ItemType Directory -Path $preexisting -Force | Out-Null
Set-Content -LiteralPath (Join-Path $preexisting 'marker.txt') -Value 'preexisting' -Encoding utf8NoBOM

try {
    $env:NAI_PROVISION_TEST_CRASH_AFTER = '1'
    & pwsh -NoProfile -File $script -DeliveryRoot $DeliveryRoot -Root $root 2>&1 | Out-Null
    $crashExit = $LASTEXITCODE
    Remove-Item Env:NAI_PROVISION_TEST_CRASH_AFTER
    if ($crashExit -ne 42) { throw "expected injected crash exit 42, got $crashExit" }
    $txn = Get-ChildItem -LiteralPath (Join-Path $root '.provisioning\transactions') -Filter '*.json' -File |
        Select-Object -First 1
    if ($null -eq $txn) { throw 'crash did not leave an in-progress transaction' }
    $journal = Get-Content -LiteralPath $txn.FullName -Raw | ConvertFrom-Json
    if ($journal.status -ne 'in-progress') { throw "expected in-progress, got $($journal.status)" }
    if (@($journal.created).Count -eq 0) { throw 'journal did not record the created host target' }

    & pwsh -NoProfile -File $script -DeliveryRoot $DeliveryRoot -Root $root 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "recovery provisioning failed with $LASTEXITCODE" }
    $receipt = Get-Content -LiteralPath (Join-Path $root 'provisioning.receipt.json') -Raw | ConvertFrom-Json
    if ($receipt.version -ne '0.1.6') { throw 'receipt version mismatch' }
    if (@($receipt.recovery).Count -eq 0) { throw 'recovery was not reported in the receipt' }
    if (-not (Test-Path -LiteralPath $preexisting)) { throw 'preexisting installation was removed' }
    if (-not (Test-Path -LiteralPath (Join-Path $preexisting 'marker.txt'))) { throw 'preexisting marker was removed' }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'runtime\0.1.6\nai-fabric-host.exe'))) { throw 'host was not installed after recovery' }

    # A recovered journal is retained as evidence but must never be replayed.
    & pwsh -NoProfile -File $script -DeliveryRoot $DeliveryRoot -Root $root 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'idempotent rerun failed' }
    $receipt2 = Get-Content -LiteralPath (Join-Path $root 'provisioning.receipt.json') -Raw | ConvertFrom-Json
    if (@($receipt2.recovery).Count -ne 0) { throw 'recovered journal was replayed on a later run' }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'runtime\0.1.6\nai-fabric-host.exe'))) { throw 'recovered host was removed by a later run' }
    Write-Output 'PASS: killed-process provisioning recovery'
} finally {
    Remove-Item Env:NAI_PROVISION_TEST_CRASH_AFTER -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

