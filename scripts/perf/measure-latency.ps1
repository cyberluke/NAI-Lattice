#requires -Version 7.0
<#
.SYNOPSIS
  Collect p50/p95/p99 latency for the Lattice host request surface.

.DESCRIPTION
  Probes tail, summary, six-widget snapshot, SSE initial/reconnect, a
  time-bounded historical query and a trace investigation. It is read-only and
  refuses production 8787 unless -AllowProduction is supplied.

.EXAMPLE
  pwsh -File scripts/perf/measure-latency.ps1 -Port 8920 -Samples 30
#>
param(
    [int]$Port = 8920,
    [int]$Samples = 30,
    [string]$OutFile = '',
    [switch]$AllowProduction
)

$ErrorActionPreference = 'Stop'
if ($Port -eq 8787 -and -not $AllowProduction) {
    throw 'Port 8787 is production; use an isolated QA port or pass -AllowProduction explicitly.'
}

$base = "http://127.0.0.1:$Port"
$widgetIds = 'hardware.cpu,hardware.memory,hardware.gpu.dedicated,hardware.npu,lattice.summary,lattice.activity'

function Get-Percentile([double[]]$Values, [double]$Percentile) {
    $sorted = @($Values | Sort-Object)
    if ($sorted.Count -eq 0) { return $null }
    $index = [math]::Ceiling($Percentile * $sorted.Count) - 1
    if ($index -lt 0) { $index = 0 }
    if ($index -ge $sorted.Count) { $index = $sorted.Count - 1 }
    return [math]::Round($sorted[$index], 2)
}

function Measure-Http([string]$Path) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    try {
        Invoke-WebRequest -UseBasicParsing -Uri "$base$Path" -TimeoutSec 60 | Out-Null
        $watch.Stop()
        return [math]::Round($watch.Elapsed.TotalMilliseconds, 2)
    }
    catch {
        $watch.Stop()
        return -1
    }
}

function Measure-Sse([string]$Path) {
    $client = [System.Net.Http.HttpClient]::new()
    $watch = [Diagnostics.Stopwatch]::StartNew()
    try {
        $response = $client.GetAsync("$base$Path", [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $reader = [System.IO.StreamReader]::new($stream)
        $lineTask = $reader.ReadLineAsync()
        if (-not $lineTask.Wait(10000)) { throw 'SSE first line timeout' }
        $watch.Stop()
        return [math]::Round($watch.Elapsed.TotalMilliseconds, 2)
    }
    catch {
        $watch.Stop()
        return -1
    }
    finally {
        if ($reader) { $reader.Dispose() }
        if ($response) { $response.Dispose() }
        $client.Dispose()
    }
}

function Measure-Set([string]$Name, [scriptblock]$Probe) {
    $values = @()
    for ($i = 0; $i -lt $Samples; $i++) {
        $values += & $Probe
    }
    $ok = @($values | Where-Object { $_ -ge 0 })
    [pscustomobject]@{
        operation = $Name
        samples   = $Samples
        failures  = $Samples - $ok.Count
        p50_ms    = Get-Percentile $ok 0.50
        p95_ms    = Get-Percentile $ok 0.95
        p99_ms    = Get-Percentile $ok 0.99
        min_ms    = if ($ok.Count) { ($ok | Measure-Object -Minimum).Minimum } else { $null }
        max_ms    = if ($ok.Count) { ($ok | Measure-Object -Maximum).Maximum } else { $null }
    }
}

$projection = $null
try {
    $projection = (Invoke-RestMethod "$base/lattice/api/query?since_ms=0&limit=1" -TimeoutSec 30).projection
} catch { }
$since = if ($projection -and $projection.coverage -and $projection.coverage.firstTsMs) {
    [int64]$projection.coverage.firstTsMs + 1000
} else {
    [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 600000
}
$until = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$traceId = 'probe-none' # unknown trace still exercises the bounded ledger fallback

$hwm = if ($projection -and $projection.appliedSequence) { [int64]$projection.appliedSequence } else { 0 }
$hotAfter = if ($hwm -gt 10) { $hwm - 10 } else { 1 }
$knownTrace = $null
try {
    $traces = Invoke-RestMethod "$base/lattice/api/traces?window=900000" -TimeoutSec 30
    if ($traces.traces -and $traces.traces.Count -gt 0) { $knownTrace = $traces.traces[0].traceId }
} catch { }

$results = @()
$results += Measure-Set 'tail_100' { Measure-Http '/lattice/api?limit=100' }
$results += Measure-Set 'summary' { Measure-Http '/lattice/api/summary' }
$results += Measure-Set 'widgets_6' { Measure-Http "/lattice/api/widgets/snapshot?ids=$widgetIds" }
$results += Measure-Set 'sse_initial' { Measure-Sse '/lattice/events' }
$results += Measure-Set 'sse_cursor_hot' { Measure-Sse "/lattice/events?after=$hotAfter" }
$results += Measure-Set 'sse_cursor_reconnect' { Measure-Sse '/lattice/events?after=1' }
$results += Measure-Set 'historical_indexed' { Measure-Http "/lattice/api/query?since_ms=$since&until_ms=$until&limit=100" }
$results += Measure-Set 'historical_partial' { Measure-Http '/lattice/api/query?since_ms=0&limit=100' }
$results += Measure-Set 'trace_investigation' { Measure-Http "/lattice/api/v2/traces/$traceId/graph" }
if ($knownTrace) {
    $results += Measure-Set 'trace_investigation_known' { Measure-Http "/lattice/api/v2/traces/$knownTrace/graph" }
}

$results | Format-Table -AutoSize
$json = $results | ConvertTo-Json -Depth 4
$json
if ($OutFile) {
    $json | Set-Content -LiteralPath $OutFile -Encoding utf8
}
