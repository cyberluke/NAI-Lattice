#Requires -Version 7.0
<#
.SYNOPSIS
  Release-candidate activation gate against the actual signed 0.1.7 host.

.DESCRIPTION
  Starts an isolated 0.1.5 monitor from a copy of the production binary, stages
  the signed 0.1.7 candidate under <base>\runtime\0.1.7, and drives the real
  file-handshake activation helper. Then submits a corrupt 0.1.8 candidate and
  verifies rollback leaves 0.1.7 serving. Never touches the production root,
  production endpoint or PID. The temporary tree is removed after evidence.
#>
[CmdletBinding()]
param(
    [string]$PreviousExe = (Join-Path $env:LOCALAPPDATA 'NAI\Lattice\runtime\0.1.5\nai-fabric-host.exe'),
    [string]$PreviousManifest = (Join-Path $env:LOCALAPPDATA 'NAI\Lattice\runtime\0.1.5\host-manifest.json'),
    [string]$CandidateExe = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\nai-fabric-host.exe',
    [string]$CandidateManifest = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\host-manifest.json',
    [int]$Port = 8813,
    [string]$Instance = 'qa-act-017',
    [string]$Out = 'D:\_SATIN_AI\NAI-Lattice\tools\webview2-smoke\out\release-017b-activation\activation.json'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$activationHelper = Join-Path $repo 'scripts\internal\activate-runtime.ps1'

foreach ($required in @($PreviousExe, $PreviousManifest, $CandidateExe, $CandidateManifest, $activationHelper)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "required file missing: $required"
    }
}

$base = Join-Path $env:TEMP ("nai-act-017-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$root = Join-Path $base 'v1'
$runtime = Join-Path $base 'runtime'
$localAppData = Join-Path $base 'localappdata'
$extensions = 'D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\extensions'
New-Item -ItemType Directory -Force -Path $root, $runtime, (Join-Path $runtime '0.1.5'), $localAppData | Out-Null
Copy-Item -LiteralPath $PreviousExe -Destination (Join-Path $runtime '0.1.5\nai-fabric-host.exe') -Force
Copy-Item -LiteralPath $PreviousManifest -Destination (Join-Path $runtime '0.1.5\host-manifest.json') -Force
New-Item -ItemType Directory -Force -Path (Join-Path $runtime '0.1.7') | Out-Null
Copy-Item -LiteralPath $CandidateExe -Destination (Join-Path $runtime '0.1.7\nai-fabric-host.exe') -Force
Copy-Item -LiteralPath $CandidateManifest -Destination (Join-Path $runtime '0.1.7\host-manifest.json') -Force

function Get-Endpoint {
    $path = Join-Path $root 'endpoint.json'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try { return Get-Content -LiteralPath $path -Raw | ConvertFrom-Json } catch { return $null }
}

function Wait-Endpoint([int]$Seconds = 30) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $endpoint = Get-Endpoint
        if ($null -ne $endpoint -and $endpoint.instance -eq $Instance) {
            $process = Get-Process -Id $endpoint.pid -ErrorAction SilentlyContinue
            if ($null -ne $process) { return $endpoint }
        }
        Start-Sleep -Milliseconds 100
    }
    throw "isolated previous host did not publish a live endpoint under $root"
}

function Stop-IsolatedHosts {
    $all = Get-CimInstance Win32_Process -Filter "name = 'nai-fabric-host.exe'" -ErrorAction SilentlyContinue
    foreach ($process in $all) {
        $path = [string]$process.ExecutablePath
        if ($path.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}

$previousPid = $null
$result = [ordered]@{
    schema = 1
    base = $base
    previous = '0.1.5'
    candidate = '0.1.7'
    port = $Port
    tests = [ordered]@{}
}
try {
    $env:NAI_LATTICE_ROOT = $root
    $env:NAI_LATTICE_INSTANCE = $Instance
    $env:HELLDESK_CTRL_PORT = [string]$Port
    $env:LOCALAPPDATA = $localAppData
    $env:NAI_LATTICE_EXTENSIONS_DIR = $extensions
    $previous = Start-Process -FilePath (Join-Path $runtime '0.1.5\nai-fabric-host.exe') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $base 'monitor.stdout.log') -RedirectStandardError (Join-Path $base 'monitor.stderr.log')
    $previousPid = $previous.Id
    $endpoint = Wait-Endpoint
    $tokenPath = Join-Path $base 'control.token'
    $deadline = (Get-Date).AddSeconds(15)
    while (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
    if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) { throw 'control token was not created' }
    $result.tests.previousStarted = [ordered]@{ pid = $endpoint.pid; instance_id = $endpoint.instance_id; control_port = $endpoint.control_http_port }

    $activateOutput = & $activationHelper -Base $base -StagedDir (Join-Path $runtime '0.1.7') -Version '0.1.7' -TimeoutSeconds 45 2>&1
    $activateCode = $LASTEXITCODE
    $result.tests.upgrade = [ordered]@{ exit = $activateCode; output = ($activateOutput -join "`n") }
    if ($activateCode -ne 0) { throw "activation helper failed with exit $activateCode" }

    $active = Get-Content -LiteralPath (Join-Path $base 'active.json') -Raw | ConvertFrom-Json
    $result.tests.upgrade.active = $active
    if ($active.version -ne '0.1.7') { throw "active.json version is $($active.version), expected 0.1.7" }
    $endpoint7 = Get-Endpoint
    if ($null -eq $endpoint7) { throw 'no endpoint after activation' }
    $result.tests.upgrade.endpoint = $endpoint7
    $catalog = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/lattice/api/extensions" -TimeoutSec 10
    $result.tests.upgrade.host = $catalog.host
    $result.tests.upgrade.modules = @($catalog.modules | Select-Object id, version, loadable)
    if ($catalog.host.version -ne '0.1.7') { throw "serving host is $($catalog.host.version), expected 0.1.7" }

    $brokenDir = Join-Path $runtime '0.1.8'
    New-Item -ItemType Directory -Force -Path $brokenDir | Out-Null
    $brokenExe = Join-Path $brokenDir 'nai-fabric-host.exe'
    [IO.File]::WriteAllBytes($brokenExe, [Text.Encoding]::ASCII.GetBytes('not a PE executable'))
    $brokenSha = (Get-FileHash -LiteralPath $brokenExe -Algorithm SHA256).Hash.ToLowerInvariant()
    [ordered]@{
        version = '0.1.8'
        protocol_min = 1
        protocol_max = 1
        storage_schema = 1
        target = 'x86_64-pc-windows-msvc'
        sha256 = $brokenSha
        source = 'NAI-Lattice'
        git = 'broken'
        signature_status = 'NotSigned'
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $brokenDir 'host-manifest.json') -Encoding utf8
    $rollbackOutput = & $activationHelper -Base $base -StagedDir $brokenDir -Version '0.1.8' -AllowUnsigned -TimeoutSeconds 45 2>&1
    $rollbackCode = $LASTEXITCODE
    $result.tests.rollback = [ordered]@{ exit = $rollbackCode; output = ($rollbackOutput -join "`n") }
    $activeAfter = Get-Content -LiteralPath (Join-Path $base 'active.json') -Raw | ConvertFrom-Json
    $result.tests.rollback.active = $activeAfter
    $endpointAfter = Get-Endpoint
    $result.tests.rollback.endpoint = $endpointAfter
    $catalogAfter = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/lattice/api/extensions" -TimeoutSec 10
    $result.tests.rollback.host = $catalogAfter.host
    if ($rollbackCode -ne 2) { throw "broken candidate did not roll back (exit $rollbackCode)" }
    if ($activeAfter.version -ne '0.1.7') { throw "active.json changed after rollback: $($activeAfter.version)" }
    if ($catalogAfter.host.version -ne '0.1.7') { throw "serving host after rollback is $($catalogAfter.host.version)" }

    $result.ok = $true
}
catch {
    $result.ok = $false
    $result.error = $_.Exception.Message
}
finally {
    Stop-IsolatedHosts
    $outDir = Split-Path -Parent $Out
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $Out -Encoding utf8
    if ($result.ok) { Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue }
    $previousPid | Out-Null
}
$result | ConvertTo-Json -Depth 12
if (-not $result.ok) { exit 1 }
