#Requires -Version 7.0
<#
.SYNOPSIS
  Rollback gate for the signed 0.1.7 monitor itself.
.DESCRIPTION
  Starts the signed 0.1.7 release host as the isolated monitor, submits a
  corrupt 0.1.8 candidate, and verifies the monitor returns to a healthy 0.1.7
  endpoint. This isolates the fixed SurrealKV lifecycle path from the older
  production monitor. No production root or PID is touched.
#>
[CmdletBinding()]
param(
    [string]$ReleaseExe = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\nai-fabric-host.exe',
    [string]$ReleaseManifest = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\host-manifest.json',
    [int]$Port = 8814,
    [string]$Instance = 'qa-roll-017',
    [string]$Out = 'D:\_SATIN_AI\NAI-Lattice\tools\webview2-smoke\out\release-017b-activation\rollback-017.json'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$helper = Join-Path $repo 'scripts\internal\activate-runtime.ps1'
foreach ($f in @($ReleaseExe, $ReleaseManifest, $helper)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "missing $f" }
}
$base = Join-Path $env:TEMP ("nai-roll-017-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$root = Join-Path $base 'v1'
$runtime = Join-Path $base 'runtime'
$localAppData = Join-Path $base 'localappdata'
$extensions = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\extensions'
New-Item -ItemType Directory -Force -Path $root, $runtime, (Join-Path $runtime '0.1.7'), $localAppData | Out-Null
Copy-Item -LiteralPath $ReleaseExe -Destination (Join-Path $runtime '0.1.7\nai-fabric-host.exe') -Force
Copy-Item -LiteralPath $ReleaseManifest -Destination (Join-Path $runtime '0.1.7\host-manifest.json') -Force
$result = [ordered]@{ schema = 1; base = $base; port = $Port; release = '0.1.7'; broker = '0.1.8-broken'; steps = [ordered]@{} }
function Get-Endpoint {
    $p = Join-Path $root 'endpoint.json'
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return $null }
    try { Get-Content -LiteralPath $p -Raw | ConvertFrom-Json } catch { $null }
}
function Wait-Endpoint([int]$Seconds = 30) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $ep = Get-Endpoint
        if ($null -ne $ep -and $ep.instance -eq $Instance -and (Get-Process -Id $ep.pid -ErrorAction SilentlyContinue)) { return $ep }
        Start-Sleep -Milliseconds 100
    }
    throw 'release monitor did not publish an endpoint'
}
function Stop-Isolated {
    Get-CimInstance Win32_Process -Filter "name = 'nai-fabric-host.exe'" -ErrorAction SilentlyContinue |
        Where-Object { ([string]$_.ExecutablePath).StartsWith($base, [StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
try {
    $env:NAI_LATTICE_ROOT = $root
    $env:NAI_LATTICE_INSTANCE = $Instance
    $env:HELLDESK_CTRL_PORT = [string]$Port
    $env:LOCALAPPDATA = $localAppData
    $env:NAI_LATTICE_EXTENSIONS_DIR = $extensions
    $monitor = Start-Process -FilePath (Join-Path $runtime '0.1.7\nai-fabric-host.exe') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $base 'monitor.stdout.log') -RedirectStandardError (Join-Path $base 'monitor.stderr.log')
    $endpoint = Wait-Endpoint
    $tokenPath = Join-Path $base 'control.token'
    $deadline = (Get-Date).AddSeconds(15)
    while (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) { throw 'control token missing' }
    $result.steps.started = [ordered]@{ pid = $endpoint.pid; instance_id = $endpoint.instance_id }
    $broken = Join-Path $runtime '0.1.8'
    New-Item -ItemType Directory -Force -Path $broken | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $broken 'nai-fabric-host.exe'), [Text.Encoding]::ASCII.GetBytes('not a PE executable'))
    $sha = (Get-FileHash -LiteralPath (Join-Path $broken 'nai-fabric-host.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
    [ordered]@{ version='0.1.8'; protocol_min=1; protocol_max=1; storage_schema=1; target='x86_64-pc-windows-msvc'; sha256=$sha; source='NAI-Lattice'; git='broken'; signature_status='NotSigned' } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $broken 'host-manifest.json') -Encoding utf8
    $output = & $helper -Base $base -StagedDir $broken -Version '0.1.8' -AllowUnsigned -TimeoutSeconds 45 2>&1
    $code = $LASTEXITCODE
    $result.steps.rollback = [ordered]@{ exit=$code; output=($output -join "`n") }
    $status = if (Test-Path (Join-Path $base 'activation.status.json')) { Get-Content -Raw (Join-Path $base 'activation.status.json') | ConvertFrom-Json } else { $null }
    $result.steps.rollback.status = $status
    $endpointAfter = Wait-Endpoint 20
    $result.steps.rollback.endpoint = $endpointAfter
    $catalog = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/lattice/api/extensions" -TimeoutSec 10
    $result.steps.rollback.host = $catalog.host
    $result.ok = ($code -eq 2 -and $null -ne $status -and $status.phase -eq 'rolled_back' -and $catalog.host.version -eq '0.1.7')
    if (-not $result.ok) { throw "rollback did not return a healthy 0.1.7 (exit=$code phase=$($status.phase) host=$($catalog.host.version))" }
}
catch {
    $result.ok = $false
    $result.error = $_.Exception.Message
}
finally {
    Stop-Isolated
    $dir = Split-Path -Parent $Out
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $Out -Encoding utf8
    if ($result.ok) { Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue }
}
$result | ConvertTo-Json -Depth 12
if (-not $result.ok) { exit 1 }
