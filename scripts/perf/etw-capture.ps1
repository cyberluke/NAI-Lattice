#requires -Version 7.0
<#
.SYNOPSIS
  Capture an elevated ETW trace of the live NAI Lattice host for idle-cost triage.

.DESCRIPTION
  WPR CPU sampling requires SeSystemProfilePrivilege, so this script must run
  elevated. It records CPU sampled stacks, FileIO and DiskIO for a bounded
  window while the host is already running; it never starts or stops the host.

  Output ETL path is printed and also written to <OutFile>.path.txt so the
  non-elevated caller can locate it after the UAC-elevated process exits.

.EXAMPLE
  Start-Process pwsh -Verb RunAs -ArgumentList '-NoProfile','-File',
    'scripts/perf/etw-capture.ps1','-Seconds','20',
    '-OutFile','C:\Temp\nai-lattice-etw.etl' -Wait
#>
param(
    [int]$Seconds = 20,
    [string]$OutFile = (Join-Path $env:TEMP ("nai-lattice-etw-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".etl"))
)

$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'ETW CPU sampling requires an elevated PowerShell (Administrator).'
}

wpr -cancel 2>$null | Out-Null
if (Test-Path -LiteralPath $OutFile) { Remove-Item -LiteralPath $OutFile -Force }

Write-Output "capture_start=$((Get-Date).ToString('o')) seconds=$Seconds out=$OutFile"
wpr -start CPU -start FileIO -start DiskIO -filemode
try {
    Start-Sleep -Seconds $Seconds
}
finally {
    wpr -stop $OutFile
}

Set-Content -LiteralPath ($OutFile + '.path.txt') -Value $OutFile -Encoding utf8
Write-Output "capture_stop=$((Get-Date).ToString('o'))"
Write-Output "etl=$OutFile"
