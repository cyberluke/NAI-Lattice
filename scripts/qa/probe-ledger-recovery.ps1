#Requires -Version 7.0
<#
.SYNOPSIS
  Prove crash recovery on a COPY of a real Lattice active segment.

.DESCRIPTION
  Copies <SourceRoot>\ledger\active\active.segment into an isolated QA root,
  starts the host worker with NAI_LATTICE_ROOT/NAI_LATTICE_INSTANCE and
  non-production control ports, waits for readiness, then reports whether the
  runtime recovered and whether the startup rotation sealed an oversized
  legacy segment.

  The live runtime is never opened for write, stopped, or reconfigured. The
  source segment is copied with FileShare.ReadWrite because the live host keeps
  it open for append.

.PARAMETER SourceRoot
  Live runtime root. Default: %LOCALAPPDATA%\NAI\Lattice\v1

.PARAMETER Binary
  Host binary under test. Default: <repo>\target\debug\nai-fabric-host.exe

.PARAMETER TimeoutSeconds
  Readiness deadline. Default: 180

.PARAMETER KeepWorkDir
  Keep the copied ledger for inspection. Default: remove after the probe.

.EXAMPLE
  pwsh ./scripts/qa/probe-ledger-recovery.ps1
#>
[CmdletBinding()]
param(
    [string]$SourceRoot = (Join-Path $env:LOCALAPPDATA 'NAI\Lattice\v1'),
    [string]$Binary = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'target\debug\nai-fabric-host.exe'),
    [string]$WorkDir = (Join-Path $env:TEMP ('nai-lattice-ledger-probe-' + [guid]::NewGuid().ToString('N'))),
    [int]$TimeoutSeconds = 180,
    [switch]$KeepWorkDir
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$sourceActive = Join-Path $SourceRoot 'ledger\active\active.segment'
$runtimeRoot = Join-Path $WorkDir 'v1'
$activeDir = Join-Path $runtimeRoot 'ledger\active'
$sealedDir = Join-Path $runtimeRoot 'ledger\sealed'
$stdout = Join-Path $WorkDir 'probe.stdout.log'
$stderr = Join-Path $WorkDir 'probe.stderr.log'
$workerLog = Join-Path $runtimeRoot 'host-worker.log'
$evidenceDir = Join-Path $repo 'qa\evidence\ledger-recovery-probe'

if (-not (Test-Path -LiteralPath $sourceActive)) {
    throw "source active segment not found: $sourceActive"
}
if (-not (Test-Path -LiteralPath $Binary)) {
    throw "host binary not found: $Binary (build it with cargo build -p nai-fabric-host --bin nai-fabric-host)"
}

New-Item -ItemType Directory -Force -Path $activeDir, $sealedDir, $WorkDir, $evidenceDir | Out-Null

$before = (Get-Item -LiteralPath $sourceActive).Length
$source = [IO.File]::Open($sourceActive, 'Open', 'Read', 'ReadWrite')
try {
    $target = [IO.File]::Create((Join-Path $activeDir 'active.segment'))
    try {
        $source.CopyTo($target)
    }
    finally {
        $target.Dispose()
    }
}
finally {
    $source.Dispose()
}

$previous = @{
    NAI_LATTICE_ROOT = $env:NAI_LATTICE_ROOT
    NAI_LATTICE_INSTANCE = $env:NAI_LATTICE_INSTANCE
    HELLDESK_CTRL_PORT = $env:HELLDESK_CTRL_PORT
    NAI_LATTICE_JSON_PORT = $env:NAI_LATTICE_JSON_PORT
    RUST_LOG = $env:RUST_LOG
}

$proc = $null
$ready = $false
$errorLine = $null
try {
    $env:NAI_LATTICE_ROOT = $runtimeRoot
    $env:NAI_LATTICE_INSTANCE = 'ledger-recovery-probe'
    $env:HELLDESK_CTRL_PORT = '18787'
    $env:NAI_LATTICE_JSON_PORT = '18789'
    if ([string]::IsNullOrWhiteSpace($env:RUST_LOG)) { $env:RUST_LOG = 'info' }

    $proc = Start-Process -FilePath $Binary -ArgumentList '--child' -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) { break }
        # The worker routes tracing to <root>\host-worker.log; stdout only carries
        # the supervisor banner. Read the real lifecycle log.
        if (Test-Path -LiteralPath $workerLog) {
            $text = Get-Content -LiteralPath $workerLog -Raw -ErrorAction SilentlyContinue
            if ($text -match 'NAI fabric host ready') { $ready = $true; break }
            if ($text -match 'fatal: failed to open Lattice runtime') {
                $errorLine = ($text -split "`r?`n" | Where-Object { $_ -match 'fatal: failed to open Lattice runtime' } | Select-Object -Last 1)
                break
            }
        }
        Start-Sleep -Milliseconds 500
    }
}
finally {
    if ($proc -ne $null -and -not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $null = $proc.WaitForExit(5000)
    }
    foreach ($key in $previous.Keys) {
        if ($null -eq $previous[$key]) { Remove-Item "Env:$key" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$key" $previous[$key] }
    }
}

$after = if (Test-Path -LiteralPath (Join-Path $activeDir 'active.segment')) {
    (Get-Item -LiteralPath (Join-Path $activeDir 'active.segment')).Length
}
else { -1 }
$sealed = @(Get-ChildItem -LiteralPath $sealedDir -Recurse -File -Filter '*.segment' -ErrorAction SilentlyContinue)
$stdoutText = if (Test-Path -LiteralPath $stdout) { Get-Content -LiteralPath $stdout -Raw -ErrorAction SilentlyContinue } else { '' }
$stderrText = if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue } else { '' }
$workerText = if (Test-Path -LiteralPath $workerLog) { Get-Content -LiteralPath $workerLog -Raw -ErrorAction SilentlyContinue } else { '' }
$oom = ($stdoutText + "`n" + $stderrText + "`n" + $workerText) -match 'out of memory|OutOfMemory|0xc0000409'
$exitCode = if ($proc -ne $null -and $proc.HasExited) { $proc.ExitCode } else { $null }

$summary = [pscustomobject]@{
    schema = 'nai.lattice.ledger-recovery-probe.v1'
    sourceActive = $sourceActive
    sourceBytes = $before
    binary = $Binary
    ready = $ready
    recovered = ($ready -and -not $oom)
    oom = $oom
    fatal = $errorLine
    exitCode = $exitCode
    activeBytesAfter = $after
    sealedSegments = $sealed.Count
    sealedBytes = ($sealed | Measure-Object -Property Length -Sum).Sum
    workDir = $WorkDir
    stdout = $stdout
    stderr = $stderr
    workerLog = $workerLog
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$summaryPath = Join-Path $evidenceDir "ledger-recovery-$stamp.json"
$summary | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $summaryPath -Encoding utf8
if (Test-Path -LiteralPath $stdout) { Copy-Item -LiteralPath $stdout -Destination (Join-Path $evidenceDir "ledger-recovery-$stamp.stdout.log") -Force }
if (Test-Path -LiteralPath $stderr) { Copy-Item -LiteralPath $stderr -Destination (Join-Path $evidenceDir "ledger-recovery-$stamp.stderr.log") -Force }
if (Test-Path -LiteralPath $workerLog) { Copy-Item -LiteralPath $workerLog -Destination (Join-Path $evidenceDir "ledger-recovery-$stamp.worker.log") -Force }

$summary | Format-List
Write-Output "evidence=$summaryPath"

if (-not $KeepWorkDir) {
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not $summary.recovered) { exit 1 }
