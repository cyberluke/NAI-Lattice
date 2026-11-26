#Requires -Version 7.0
$ErrorActionPreference='Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$releaseExe='D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\nai-fabric-host.exe'
$releaseManifest='D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\host\host-manifest.json'
$helper=Join-Path $repo 'scripts\internal\activate-runtime.ps1'
$base=Join-Path $env:TEMP ('nai-diag-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$root=Join-Path $base 'v1'; $runtime=Join-Path $base 'runtime'; $lad=Join-Path $base 'localappdata'
New-Item -ItemType Directory -Force -Path $root,$runtime,(Join-Path $runtime '0.1.7'),$lad | Out-Null
Copy-Item $releaseExe (Join-Path $runtime '0.1.7\nai-fabric-host.exe')
Copy-Item $releaseManifest (Join-Path $runtime '0.1.7\host-manifest.json')
$env:NAI_LATTICE_ROOT=$root; $env:NAI_LATTICE_INSTANCE='qa-diag'; $env:HELLDESK_CTRL_PORT='8815'; $env:LOCALAPPDATA=$lad; $env:NAI_LATTICE_EXTENSIONS_DIR='D:\_SATIN_AI\NAI-Lattice-0.1.6-release\dist\0.1.7\extensions'
$stderr=Join-Path $base 'monitor.stderr.log'; $stdout=Join-Path $base 'monitor.stdout.log'
$mon=Start-Process -FilePath (Join-Path $runtime '0.1.7\nai-fabric-host.exe') -PassThru -WindowStyle Hidden -RedirectStandardError $stderr -RedirectStandardOutput $stdout
$epPath=Join-Path $root 'endpoint.json'; $deadline=(Get-Date).AddSeconds(30)
while (-not (Test-Path $epPath) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
if (-not (Test-Path $epPath)) { Write-Output 'NO ENDPOINT'; Get-Content $stderr -Tail 50; exit 1 }
$ep=Get-Content -Raw $epPath | ConvertFrom-Json
Write-Output "endpoint pid=$($ep.pid) monitor=$($mon.Id) base=$base"
$tokenPath=Join-Path $base 'control.token'; $deadline=(Get-Date).AddSeconds(15)
while (-not (Test-Path $tokenPath) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
$broken=Join-Path $runtime '0.1.8'; New-Item -ItemType Directory -Force -Path $broken | Out-Null
[IO.File]::WriteAllBytes((Join-Path $broken 'nai-fabric-host.exe'),[Text.Encoding]::ASCII.GetBytes('not a PE executable'))
$sha=(Get-FileHash (Join-Path $broken 'nai-fabric-host.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
[ordered]@{version='0.1.8';protocol_min=1;protocol_max=1;storage_schema=1;target='x86_64-pc-windows-msvc';sha256=$sha;source='NAI-Lattice';git='broken';signature_status='NotSigned'}|ConvertTo-Json|Set-Content (Join-Path $broken 'host-manifest.json') -Encoding utf8
$out = & $helper -Base $base -StagedDir $broken -Version '0.1.8' -AllowUnsigned -TimeoutSeconds 15 2>&1
Write-Output "helper exit=$LASTEXITCODE"
Write-Output ($out -join "`n")
Write-Output '=== status ==='; Get-Content -Raw (Join-Path $base 'activation.status.json') -ErrorAction SilentlyContinue
Write-Output '=== monitor alive ==='; Get-Process -Id $mon.Id -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,HasExited
Write-Output '=== stderr tail ==='; Get-Content $stderr -Tail 80 -ErrorAction SilentlyContinue
Write-Output '=== stdout tail ==='; Get-Content $stdout -Tail 40 -ErrorAction SilentlyContinue
Write-Output "base=$base"
Get-CimInstance Win32_Process -Filter "name = 'nai-fabric-host.exe'" -ErrorAction SilentlyContinue | Where-Object { ([string]$_.ExecutablePath).StartsWith($base,[StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
