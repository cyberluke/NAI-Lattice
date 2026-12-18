#requires -Version 7.0
<#
.SYNOPSIS
  Read-only post-activation acceptance for an authorized NAI Lattice host.

.DESCRIPTION
  Verifies process identity, Authenticode, version, health, ledger cursor,
  projection readiness, hardware snapshot freshness, local dashboard/widget
  surfaces, extension endpoint and a historical trace query. Optionally runs
  the existing four-mode harness. Refuses production 8787 unless the caller
  explicitly passes -AllowProduction and -CtoApproved.

.EXAMPLE
  pwsh -File scripts/release/post-activation-verify.ps1 `
    -Port 8787 -ExpectedVersion 0.1.9 `
    -ExpectedHostSha256 4693349b... -AllowProduction -CtoApproved
#>
param(
    [int]$Port = 8787,
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [Parameter(Mandatory = $true)][string]$ExpectedHostSha256,
    [switch]$AllowProduction,
    [switch]$CtoApproved,
    [switch]$RunPerformance,
    [int]$PerformanceSeconds = 20
)

$ErrorActionPreference = 'Stop'
if ($Port -eq 8787 -and (-not $AllowProduction -or -not $CtoApproved)) {
    throw 'Production verification requires explicit -AllowProduction -CtoApproved.'
}

$base = "http://127.0.0.1:$Port"
$results = [System.Collections.Generic.List[object]]::new()
function Check([string]$Name, [bool]$Ok, [string]$Detail) {
    $results.Add([pscustomobject]@{ check = $Name; ok = $Ok; detail = $Detail })
    Write-Host ("{0} {1}: {2}" -f $(if ($Ok) { 'PASS' } else { 'FAIL' }), $Name, $Detail)
}

$listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
$processId = [int]$listener.OwningProcess
$process = Get-Process -Id $processId -ErrorAction Stop
$exe = $process.Path
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$sig = Get-AuthenticodeSignature -LiteralPath $exe
Check 'process.pid' ($processId -gt 0) "$processId $exe"
Check 'process.sha256' ($hash -eq $ExpectedHostSha256.ToLowerInvariant()) "actual=$hash expected=$ExpectedHostSha256"
Check 'process.authenticode' ($sig.Status -eq 'Valid') "status=$($sig.Status) signer=$($sig.SignerCertificate.Thumbprint)"

$summary = Invoke-RestMethod "$base/lattice/api/summary" -TimeoutSec 30
$version = $summary.version.host
Check 'host.version' ($version -eq $ExpectedVersion) "actual=$version expected=$ExpectedVersion"
$health = Invoke-WebRequest -UseBasicParsing "$base/health" -TimeoutSec 5
Check 'host.health' ($health.StatusCode -eq 200) "status=$($health.StatusCode)"

$projection = (Invoke-RestMethod "$base/lattice/api/query?since_ms=0&limit=1" -TimeoutSec 30).projection
Check 'projection.state' ($projection.state -eq 'READY') "state=$($projection.state)"
Check 'projection.cursor' ($projection.appliedSequence -eq $projection.ledgerHighWater) "applied=$($projection.appliedSequence) hwm=$($projection.ledgerHighWater)"
Check 'projection.bounded' ($null -ne $projection.maxEvents -and $projection.retainedEvents -le $projection.maxEvents + [math]::Ceiling($projection.maxEvents / 4)) "retained=$($projection.retainedEvents) max=$($projection.maxEvents)"

$hostMetrics = Invoke-RestMethod "$base/lattice/api/host-metrics" -TimeoutSec 10
$generated = [int64]$hostMetrics.generatedAt
$ageMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $generated
Check 'hardware.freshness' ($ageMs -ge 0 -and $ageMs -le 10000) "ageMs=$ageMs"
$widgets = Invoke-RestMethod "$base/lattice/api/widgets/snapshot?ids=hardware.cpu,hardware.memory,hardware.gpu.dedicated,hardware.npu,lattice.summary,lattice.activity" -TimeoutSec 30
Check 'widgets.snapshot' ($null -ne $widgets.widgets) 'snapshot returned'

$dashboard = Invoke-WebRequest -UseBasicParsing "$base/lattice/" -TimeoutSec 10
Check 'dashboard.local' ($dashboard.StatusCode -eq 200) "status=$($dashboard.StatusCode)"
$extensions = Invoke-WebRequest -UseBasicParsing "$base/lattice/api/extensions" -TimeoutSec 10
Check 'extensions.endpoint' ($extensions.StatusCode -eq 200) "status=$($extensions.StatusCode)"

$traceWatch = [Diagnostics.Stopwatch]::StartNew()
$trace = Invoke-RestMethod "$base/lattice/api/v2/traces/probe-none/graph" -TimeoutSec 60
$traceWatch.Stop()
Check 'trace.query' ($null -ne $trace) "elapsedMs=$([math]::Round($traceWatch.Elapsed.TotalMilliseconds, 1)) truncated=$($trace.truncated)"

if ($RunPerformance) {
    foreach ($mode in 'none', 'toolbar') {
        & (Join-Path $PSScriptRoot '..\perf\measure-host.ps1') -Port $Port -Mode $mode -Seconds $PerformanceSeconds | Out-String | Write-Host
    }
}

$failures = @($results | Where-Object { -not $_.ok }).Count
$report = [ordered]@{ schema = 1; generatedAt = [DateTime]::UtcNow.ToString('o'); port = $Port; pid = $processId; exe = $exe; failures = $failures; checks = $results }
$report | ConvertTo-Json -Depth 5
if ($failures -gt 0) { exit 2 }
