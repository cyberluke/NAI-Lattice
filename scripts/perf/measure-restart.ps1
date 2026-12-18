#requires -Version 7.0
<#
.SYNOPSIS
  Measure isolated host cold/warm start readiness on an existing data root.

.DESCRIPTION
  Starts the supplied host binary, waits until /health is up and the multi-dim
  projection reports applied == ledger high-water, then reports elapsed time,
  retained window and working set. Read-only with respect to the ledger; it
  never touches production 8787.

.EXAMPLE
  pwsh -File scripts/perf/measure-restart.ps1 `
    -Exe dist/0.1.9-candidate/host/nai-fabric-host.exe `
    -Root C:\Temp\qa-p0\v1 -Port 8920 -Instance qa-p0rc
#>
param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Root,
    [int]$Port = 8920,
    [string]$Instance = 'qa-restart',
    [int]$TimeoutSeconds = 120,
    [string]$OutFile = (Join-Path $env:TEMP 'nai-lattice-restart-readiness.json'),
    [switch]$RemoteAppsDisabled
)

$ErrorActionPreference = 'Stop'
if ($Port -eq 8787) { throw 'Use an isolated QA port, not production 8787.' }
if (-not (Test-Path -LiteralPath $Exe)) { throw "host exe not found: $Exe" }
if (-not (Test-Path -LiteralPath $Root)) { throw "data root not found: $Root" }

$env:NAI_LATTICE_ROOT = $Root
$env:NAI_LATTICE_INSTANCE = $Instance
$env:HELLDESK_CTRL_PORT = "$Port"
if ($RemoteAppsDisabled) {
    $env:NAI_LATTICE_REMOTE_APPS = '0'
} else {
    Remove-Item Env:NAI_LATTICE_REMOTE_APPS -ErrorAction SilentlyContinue
}
$env:LOCALAPPDATA = Join-Path (Split-Path -Parent $Root) 'lad'
New-Item -ItemType Directory -Path $env:LOCALAPPDATA -Force | Out-Null

$started = Get-Date
$process = Start-Process -FilePath $Exe -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path (Split-Path -Parent $Root) 'restart-host.out.log') `
    -RedirectStandardError (Join-Path (Split-Path -Parent $Root) 'restart-host.err.log')
$deadline = $started.AddSeconds($TimeoutSeconds)
$ready = $false
$projection = $null
$errorText = ''
while ((Get-Date) -lt $deadline) {
    try {
        $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
        if ($health.StatusCode -eq 200) {
            $projection = (Invoke-RestMethod -Uri "http://127.0.0.1:$Port/lattice/api/query?since_ms=0&limit=1" -TimeoutSec 10).projection
            if ($projection.state -eq 'READY' -and $projection.appliedSequence -eq $projection.ledgerHighWater) {
                $ready = $true
                break
            }
        }
    }
    catch { $errorText = $_.Exception.Message }
    Start-Sleep -Milliseconds 250
}
$elapsed = ((Get-Date) - $started).TotalSeconds
$child = Get-CimInstance Win32_Process -Filter "Name='nai-fabric-host.exe'" |
    Where-Object { $_.ParentProcessId -eq $process.Id -or $_.ProcessId -eq $process.Id } |
    Select-Object -First 1
$ws = if ($child) { (Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue).WorkingSet64 } else { 0 }
[pscustomobject]@{
    schema           = 'nai.lattice.restart-readiness.v1'
    exe              = (Resolve-Path -LiteralPath $Exe).Path
    root             = (Resolve-Path -LiteralPath $Root).Path
    port             = $Port
    ready            = $ready
    elapsed_seconds  = [math]::Round($elapsed, 2)
    monitor_pid      = $process.Id
    host_pid         = if ($child) { $child.ProcessId } else { $null }
    applied_sequence = if ($projection) { $projection.appliedSequence } else { $null }
    ledger_high_water = if ($projection) { $projection.ledgerHighWater } else { $null }
    retained_events  = if ($projection) { $projection.retainedEvents } else { $null }
    approx_bytes     = if ($projection) { $projection.approxBytes } else { $null }
    ws_mb            = [math]::Round($ws / 1MB, 1)
    last_error       = $errorText
} | ConvertTo-Json -Depth 4 | Tee-Object -FilePath $OutFile
