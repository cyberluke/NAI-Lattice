#requires -Version 7.0
<#
.SYNOPSIS
  Measure an isolated NAI Lattice host under none/toolbar/dashboard/both load.

.DESCRIPTION
  Finds the host child listening on -Port, runs the requested subscriber pattern
  for -Seconds, and reports CPU (one core and total), working set, and read/write
  throughput. It never starts, stops, or reconfigures the host, and refuses to
  target the production port unless -AllowProduction is supplied.

  Modes:
    none       no subscribers (idle)
    toolbar    NAI OS-style widget snapshot poll every 1.5 s
    dashboard  one SSE connection + summary/tail polls every 2 s
    both       toolbar + dashboard

.EXAMPLE
  pwsh -File scripts/perf/measure-host.ps1 -Port 8920 -Mode both -Seconds 30
#>
param(
    [int]$Port = 8920,
    [ValidateSet('none', 'toolbar', 'dashboard', 'both')]
    [string]$Mode = 'none',
    [int]$Seconds = 30,
    [int]$ToolbarIntervalMs = 1500,
    [int]$DashboardIntervalMs = 2000,
    [string]$OutFile = '',
    [switch]$AllowProduction
)

$ErrorActionPreference = 'Stop'
if ($Port -eq 8787 -and -not $AllowProduction) {
    throw 'Port 8787 is production; use an isolated QA port or pass -AllowProduction explicitly.'
}

$listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
$processId = [int]$listener.OwningProcess
$base = "http://127.0.0.1:$Port"
$logicalCores = [Environment]::ProcessorCount
$process = Get-Process -Id $processId -ErrorAction Stop
$cpuStart = $process.CPU
$wsPeak = $process.WorkingSet64
$privatePeak = $process.PrivateMemorySize64
$ioRead = [double]0
$ioWrite = [double]0
$ioSamples = 0

$load = Start-Job -ScriptBlock {
    param($Base, $Mode, $Seconds, $ToolbarIntervalMs, $DashboardIntervalMs)
    $deadline = (Get-Date).AddSeconds($Seconds)
    $sseClient = $null
    $sseReader = $null
    if ($Mode -in @('dashboard', 'both')) {
        $sseClient = [System.Net.Http.HttpClient]::new()
        $stream = $sseClient.GetStreamAsync("$Base/lattice/events").GetAwaiter().GetResult()
        $sseReader = [System.IO.StreamReader]::new($stream)
        # Keep the SSE stream alive for the whole measurement window.
        $null = $sseReader.ReadLineAsync()
    }
    $lastToolbar = [datetime]::MinValue
    $lastDashboard = [datetime]::MinValue
    while ((Get-Date) -lt $deadline) {
        $now = Get-Date
        if ($Mode -in @('toolbar', 'both') -and ($now - $lastToolbar).TotalMilliseconds -ge $ToolbarIntervalMs) {
            $ids = 'hardware.cpu,hardware.memory,hardware.gpu.dedicated,hardware.npu,lattice.summary,lattice.activity'
            try { Invoke-WebRequest -UseBasicParsing -Uri "$Base/lattice/api/widgets/snapshot?ids=$ids" -TimeoutSec 10 | Out-Null } catch { }
            $lastToolbar = $now
        }
        if ($Mode -in @('dashboard', 'both') -and ($now - $lastDashboard).TotalMilliseconds -ge $DashboardIntervalMs) {
            try { Invoke-WebRequest -UseBasicParsing -Uri "$Base/lattice/api/summary" -TimeoutSec 10 | Out-Null } catch { }
            try { Invoke-WebRequest -UseBasicParsing -Uri "$Base/lattice/api?limit=100" -TimeoutSec 10 | Out-Null } catch { }
            $lastDashboard = $now
        }
        Start-Sleep -Milliseconds 200
    }
    if ($sseReader) { $sseReader.Dispose() }
    if ($sseClient) { $sseClient.Dispose() }
} -ArgumentList $base, $Mode, $Seconds, $ToolbarIntervalMs, $DashboardIntervalMs

try {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        $process.Refresh()
        if ($process.WorkingSet64 -gt $wsPeak) { $wsPeak = $process.WorkingSet64 }
        if ($process.PrivateMemorySize64 -gt $privatePeak) { $privatePeak = $process.PrivateMemorySize64 }
        $perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue |
            Where-Object { $_.IDProcess -eq $processId } |
            Select-Object -First 1
        if ($perf) {
            $ioRead += [double]$perf.IOReadBytesPersec
            $ioWrite += [double]$perf.IOWriteBytesPersec
            $ioSamples++
        }
    }
}
finally {
    if ($load.State -eq 'Running') { Stop-Job -Job $load -ErrorAction SilentlyContinue }
    Remove-Job -Job $load -Force -ErrorAction SilentlyContinue
}

$process.Refresh()
$cpuSeconds = [math]::Max(0, $process.CPU - $cpuStart)
$result = [pscustomobject]@{
    port              = $Port
    mode              = $Mode
    pid               = $processId
    seconds           = $Seconds
    cpu_seconds       = [math]::Round($cpuSeconds, 3)
    cpu_pct_one_core  = [math]::Round($cpuSeconds / $Seconds * 100, 2)
    cpu_pct_total     = [math]::Round($cpuSeconds / $Seconds / $logicalCores * 100, 3)
    cpu_core_equivalents = [math]::Round($cpuSeconds / $Seconds, 4)
    normalized_system_pct = [math]::Round($cpuSeconds / $Seconds / $logicalCores * 100, 3)
    ws_end_mb         = [math]::Round($process.WorkingSet64 / 1MB, 1)
    ws_peak_mb        = [math]::Round($wsPeak / 1MB, 1)
    private_end_mb    = [math]::Round($process.PrivateMemorySize64 / 1MB, 1)
    private_peak_mb   = [math]::Round($privatePeak / 1MB, 1)
    io_read_kbps_avg  = if ($ioSamples) { [math]::Round($ioRead / $ioSamples / 1KB, 1) } else { 0 }
    io_write_kbps_avg = if ($ioSamples) { [math]::Round($ioWrite / $ioSamples / 1KB, 1) } else { 0 }
    logical_cores     = $logicalCores
}
$result | Format-List
if ($OutFile) {
    $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $OutFile -Encoding utf8
}
