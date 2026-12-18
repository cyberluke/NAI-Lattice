#requires -Version 7.0
<#
.SYNOPSIS
  Isolated capability-policy smoke test for a NAI Lattice release.

.DESCRIPTION
  Starts the release host under several capability profiles against a scratch
  runtime root and records what the host actually serves:

    * restricted default (no policy)          → remote applications disabled
    * legacy NAI_LATTICE_REMOTE_APPS=1        → still disabled (policy required)
    * standalone authorized policy             → enabled, fixed FINOS origins
    * nai-os policy, boundary unqualified      → disabled
    * nai-os policy, boundary qualified        → enabled (independent profile)

  Also checks the packaged dashboard CSP, signed extension catalog and the
  FINOS directory/preview surfaces when the network is reachable.

  It never touches %LOCALAPPDATA%\NAI\Lattice and never starts the shell.

.EXAMPLE
  pwsh ./scripts/release/smoke-capability-policy.ps1 `
    -HostExe dist/0.1.13/host/nai-fabric-host.exe `
    -ExtensionsDir dist/0.1.13/extensions `
    -Out dist/0.1.13/evidence/capability-policy-smoke.json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$HostExe,
    [Parameter(Mandatory = $true)][string]$ExtensionsDir,
    [string]$ScratchRoot = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'target\release-smoke'),
    [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'
$HostExe = (Resolve-Path -LiteralPath $HostExe).Path
$ExtensionsDir = (Resolve-Path -LiteralPath $ExtensionsDir).Path
$ScratchRoot = [System.IO.Path]::GetFullPath($ScratchRoot)
if (Test-Path -LiteralPath $ScratchRoot) { Remove-Item -LiteralPath $ScratchRoot -Recurse -Force }
New-Item -ItemType Directory -Path $ScratchRoot -Force | Out-Null
$OutDir = Split-Path -Parent $Out
if ($OutDir) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

$envKeys = @('LOCALAPPDATA', 'NAI_LATTICE_ROOT', 'NAI_LATTICE_INSTANCE', 'NAI_LATTICE_EXTENSIONS_DIR', 'HELLDESK_CTRL_PORT', 'NAI_LATTICE_CAPABILITY_PROFILE', 'NAI_LATTICE_CAPABILITY_POLICY', 'NAI_LATTICE_REMOTE_APPS')
$saved = @{}
foreach ($key in $envKeys) { $saved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }

function Restore-Env {
    foreach ($key in $envKeys) { [Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process') }
}

function Get-FreePort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = [int]$listener.LocalEndpoint.Port
    $listener.Stop()
    return $port
}

function Get-ProfileHostProcesses([string]$root) {
    # The host executable is the release binary, not a copy under the scratch
    # root; stop exactly that image and never touch the production host.
    @(Get-CimInstance Win32_Process -Filter "Name='nai-fabric-host.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Equals($HostExe, [StringComparison]::OrdinalIgnoreCase) })
}

function Stop-ProfileHost([string]$root) {
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        $processes = Get-ProfileHostProcesses $root
        if ($processes.Count -eq 0) { return }
        $pids = @($processes | Where-Object { $_.ParentProcessId -notin $processes.ProcessId } | ForEach-Object { $_.ProcessId })
        $pids += @($processes | ForEach-Object { $_.ProcessId })
        foreach ($pidValue in ($pids | Select-Object -Unique)) {
            Stop-Process -Id $pidValue -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 400
    }
}

function Wait-Host([string]$root, [int]$timeoutSec = 90) {
    $endpointPath = Join-Path $root 'v1\endpoint.json'
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $endpointPath) {
            try {
                $endpoint = Get-Content -LiteralPath $endpointPath -Raw | ConvertFrom-Json
                if ($endpoint.pid -and (Get-Process -Id $endpoint.pid -ErrorAction SilentlyContinue)) {
                    return $endpoint
                }
            } catch { }
        }
        Start-Sleep -Milliseconds 500
    }
    throw "host did not publish an endpoint under $root"
}

function Invoke-Profile([string]$name, [string]$profile, [string]$policyPath, [string]$legacyRemote) {
    $root = Join-Path $ScratchRoot $name
    $latticeRoot = Join-Path $root 'NAI\Lattice'
    $runtimeRoot = Join-Path $latticeRoot 'v1'
    New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null
    $instance = "smk-$name"
    if ($instance.Length -gt 24) { $instance = $instance.Substring(0, 24) }
    $port = Get-FreePort
    $env:LOCALAPPDATA = (Join-Path $root 'LocalAppData')
    $env:NAI_LATTICE_ROOT = $runtimeRoot
    $env:NAI_LATTICE_INSTANCE = $instance
    $env:NAI_LATTICE_EXTENSIONS_DIR = $ExtensionsDir
    $env:HELLDESK_CTRL_PORT = "$port"
    if ($profile) { $env:NAI_LATTICE_CAPABILITY_PROFILE = $profile } else { Remove-Item Env:NAI_LATTICE_CAPABILITY_PROFILE -ErrorAction SilentlyContinue }
    if ($policyPath) { $env:NAI_LATTICE_CAPABILITY_POLICY = $policyPath } else { Remove-Item Env:NAI_LATTICE_CAPABILITY_POLICY -ErrorAction SilentlyContinue }
    if ($legacyRemote) { $env:NAI_LATTICE_REMOTE_APPS = $legacyRemote } else { Remove-Item Env:NAI_LATTICE_REMOTE_APPS -ErrorAction SilentlyContinue }

    $log = Join-Path $root 'host.log'
    try {
        $process = Start-Process -FilePath $HostExe -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru
        $endpoint = Wait-Host $latticeRoot
        $base = "http://127.0.0.1:$($endpoint.control_http_port)"
        $summary = Invoke-RestMethod -Uri "$base/lattice/api/summary" -TimeoutSec 30
        $policy = Invoke-RestMethod -Uri "$base/lattice/api/interop/policy" -TimeoutSec 30
        $dashboard = Invoke-WebRequest -UseBasicParsing -Uri "$base/lattice/" -TimeoutSec 30
        $csp = [string]$dashboard.Headers['Content-Security-Policy']
        $catalog = Invoke-RestMethod -Uri "$base/lattice/api/extensions" -TimeoutSec 60
        $modules = @($catalog.modules)
        $directoryStatus = $null
        $directoryApps = @()
        $previewStatus = $null
        try {
            $directory = Invoke-WebRequest -UseBasicParsing -SkipHttpErrorCheck -Uri "$base/lattice/api/interop/directory" -TimeoutSec 30
            $directoryStatus = [int]$directory.StatusCode
            if ($directoryStatus -eq 200) {
                $directoryJson = $directory.Content | ConvertFrom-Json
                $directoryApps = @($directoryJson.applications | Select-Object -First 3)
            }
        } catch { $directoryStatus = -1 }
        if ($policy.remoteApplicationsEnabled -and $directoryApps.Count -gt 0) {
            $appId = [uri]::EscapeDataString([string]$directoryApps[0].appId)
            $preview = Invoke-WebRequest -UseBasicParsing -SkipHttpErrorCheck -Uri "$base/lattice/api/interop/preview?appId=$appId" -TimeoutSec 30
            $previewStatus = [int]$preview.StatusCode
        } elseif (-not $policy.remoteApplicationsEnabled) {
            $preview = Invoke-WebRequest -UseBasicParsing -SkipHttpErrorCheck -Uri "$base/lattice/api/interop/preview?appId=probe" -TimeoutSec 30
            $previewStatus = [int]$preview.StatusCode
        }
        return [ordered]@{
            profile = $name
            configuredProfile = $profile
            legacyRemoteEnv = $legacyRemote
            endpoint = $endpoint
            hostVersion = $summary.version.host
            dashboardVersion = $summary.version.dashboard
            policy = $policy
            csp = [ordered]@{
                frameSrcSelf = $csp -match "frame-src 'self'"
                frameSrcFinos = $csp -match 'https://fdc3\.finos\.org'
                frameAncestorsNone = $csp -match "frame-ancestors 'none'"
            }
            directoryStatus = $directoryStatus
            directorySample = $directoryApps
            previewStatus = $previewStatus
            extensions = [ordered]@{
                count = $modules.Count
                loadable = @($modules | Where-Object { $_.loadable }).Count
                verified = @($modules | Where-Object { $_.integrity.verified -and $_.publisher.verified }).Count
                ids = @($modules | ForEach-Object { "$($_.id)@$($_.version)" })
            }
        }
    } finally {
        Stop-ProfileHost $root
    }
}

$policyRoot = Join-Path $ScratchRoot 'policies'
New-Item -ItemType Directory -Path $policyRoot -Force | Out-Null
$auth = [ordered]@{
    kind = 'cto'
    reference = 'release-0.1.13-capability-smoke'
    authorizedAtUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    expiresAtUnixMs = [DateTimeOffset]::UtcNow.AddDays(1).ToUnixTimeMilliseconds()
}
$standalone = [ordered]@{
    schema = 'nai.lattice.capability-policy.v1'
    profile = 'standalone'
    remoteApplications = [ordered]@{ enabled = $true; authorization = $auth }
    securityBoundary = [ordered]@{ qualified = $true; reference = 'standalone browser sandbox smoke' }
}
$naiosUnqualified = [ordered]@{
    schema = 'nai.lattice.capability-policy.v1'
    profile = 'nai-os'
    remoteApplications = [ordered]@{ enabled = $true; authorization = $auth }
    securityBoundary = [ordered]@{ qualified = $false; reference = '' }
}
$naiosQualified = [ordered]@{
    schema = 'nai.lattice.capability-policy.v1'
    profile = 'nai-os'
    remoteApplications = [ordered]@{ enabled = $true; authorization = $auth }
    securityBoundary = [ordered]@{ qualified = $true; reference = 'native NAI OS acceptance smoke' }
}
$standalonePath = Join-Path $policyRoot 'standalone.json'
$naiosUnqualifiedPath = Join-Path $policyRoot 'naios-unqualified.json'
$naiosQualifiedPath = Join-Path $policyRoot 'naios-qualified.json'
$standalone | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $standalonePath -Encoding utf8NoBOM
$naiosUnqualified | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $naiosUnqualifiedPath -Encoding utf8NoBOM
$naiosQualified | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $naiosQualifiedPath -Encoding utf8NoBOM

$evidence = [ordered]@{
    schema = 'nai.lattice.capability-policy-smoke.v1'
    startedAt = [DateTime]::UtcNow.ToString('o')
    hostExe = $HostExe
    hostSha256 = (Get-FileHash -LiteralPath $HostExe -Algorithm SHA256).Hash.ToLowerInvariant()
    extensionsDir = $ExtensionsDir
    runs = [System.Collections.Generic.List[object]]::new()
}
try {
    $evidence.runs.Add((Invoke-Profile 'restricted-default' '' '' ''))
    $evidence.runs.Add((Invoke-Profile 'legacy-enable' '' '' '1'))
    $evidence.runs.Add((Invoke-Profile 'standalone-authorized' 'standalone' $standalonePath ''))
    $evidence.runs.Add((Invoke-Profile 'naios-unqualified' 'nai-os' $naiosUnqualifiedPath ''))
    $evidence.runs.Add((Invoke-Profile 'naios-qualified' 'nai-os' $naiosQualifiedPath ''))
} finally {
    Restore-Env
    $evidence.finishedAt = [DateTime]::UtcNow.ToString('o')
    $evidence | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $Out -Encoding utf8NoBOM
}
$evidence | ConvertTo-Json -Depth 12

