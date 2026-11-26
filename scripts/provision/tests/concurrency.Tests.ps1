#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$DeliveryRoot = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'dist\0.1.6')
)

$ErrorActionPreference = 'Stop'
$script = Join-Path (Split-Path -Parent $PSScriptRoot) 'provision-lattice.ps1'
$temp = Join-Path $env:TEMP ('nai-provision-concurrency-' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $temp 'lattice'
$lockPath = Join-Path $root '.provisioning\provisioning.lock'
New-Item -ItemType Directory -Path (Split-Path -Parent $lockPath) -Force | Out-Null

try {
    $holder = Start-Process -FilePath pwsh -ArgumentList @(
        '-NoProfile', '-Command',
        '$s=[IO.File]::Open(''' + $lockPath + ''',[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); Start-Sleep -Seconds 20; $s.Dispose()'
    ) -PassThru -WindowStyle Hidden
    Start-Sleep -Seconds 1
    & pwsh -NoProfile -File $script -DeliveryRoot $DeliveryRoot -Root $root 2>&1 | Out-Null
    $exit = $LASTEXITCODE
    Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue
    if ($exit -eq 0) { throw 'second provisioner succeeded while the exclusive lock was held' }
    $lockText = Get-Content -LiteralPath $lockPath -Raw -ErrorAction SilentlyContinue
    if ($lockText -and ($lockText | ConvertFrom-Json).pid -eq $PID) { throw 'stale lock was stolen by the failed contender' }
    Write-Output 'PASS: exclusive provisioning lock rejects a concurrent invocation'
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
