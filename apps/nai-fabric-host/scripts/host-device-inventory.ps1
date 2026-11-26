# Static Windows device inventory for the NAI Lattice host telemetry contract.
#
# This script is embedded into the host binary with include_str! and runs once in
# the background. It never samples live counters: DXGI/PDH/Level Zero provide
# those. It only reads authoritative static identity:
#   - Win32_VideoController adapter name/driver/status/PNP identity,
#   - the active Intel display-driver INF section (ARLS_IG, ARLH_IG, ...),
#   - ComputeAccelerator NPU identity and the active DriverStore compiler.
#
# The OS-reported adapter name is preserved exactly. Architecture family is
# emitted only when the active Intel driver INF names the device section; the
# section code is kept as evidence. Unknown sections stay null, never guessed.

$ErrorActionPreference = 'SilentlyContinue'

$architectureFamilies = @{
  'ARLS' = 'Arrow Lake-S'
  'ARLH' = 'Arrow Lake-H'
  'MTL'  = 'Meteor Lake'
  'LNL'  = 'Lunar Lake'
  'PTL'  = 'Panther Lake'
  'TGL'  = 'Tiger Lake'
  'ADL'  = 'Alder Lake'
  'RKL'  = 'Rocket Lake'
  'ICL'  = 'Ice Lake'
  'JSL'  = 'Jasper Lake'
  'EHL'  = 'Elkhart Lake'
  'DG2'  = 'Intel Arc Alchemist'
  'ACM'  = 'Intel Arc Alchemist'
  'BMG'  = 'Intel Arc Battlemage'
}

$displayClass = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
$driverByDevice = @{}
Get-ChildItem $displayClass -ErrorAction SilentlyContinue | ForEach-Object {
  $properties = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
  if ($properties.MatchingDeviceId -and $properties.InfPath) {
    $driverByDevice[[string]$properties.MatchingDeviceId] = [pscustomobject]@{
      InfPath       = [string]$properties.InfPath
      DriverVersion = [string]$properties.DriverVersion
    }
  }
}

$adapters = @()
foreach ($adapter in @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue)) {
  $pnp = [string]$adapter.PNPDeviceID
  $pciPrefix = [regex]::Match($pnp, '^(PCI\\VEN_[0-9A-Fa-f]{4}&DEV_[0-9A-Fa-f]{4})').Groups[1].Value
  $architectureFamily = $null
  $architectureCode = $null
  $architectureSource = $null

  # Architecture resolution is Intel-driver-specific. Other vendors keep the
  # OS name/driver and an explicit null family, never an Intel INF match.
  if ($pciPrefix -match '^PCI\\VEN_8086&' -and $driverByDevice.ContainsKey($pciPrefix)) {
    $infPath = [string]$driverByDevice[$pciPrefix].InfPath
    $inf = Join-Path $env:WINDIR "INF\$infPath"
    if ($infPath -and (Test-Path -LiteralPath $inf)) {
      $deviceId = [regex]::Match($pnp, 'DEV_([0-9A-Fa-f]{4})').Groups[1].Value
      $line = Select-String -LiteralPath $inf -Pattern "DEV_$deviceId" -SimpleMatch |
        Select-Object -First 1
      if ($line) {
        $section = [regex]::Match($line.Line, '=\s*([A-Za-z0-9_]+)\s*,').Groups[1].Value
        if ($section) {
          $architectureCode = [regex]::Match($section, '^([A-Za-z0-9]+)_').Groups[1].Value
          if ($architectureCode -and $architectureFamilies.ContainsKey($architectureCode)) {
            $architectureFamily = [string]$architectureFamilies[$architectureCode]
          }
          $architectureSource = "Intel display driver INF ($infPath) section $section"
        }
      }
    }
  }

  $adapters += [pscustomobject]@{
    Name                = [string]$adapter.Name
    DriverVersion       = [string]$adapter.DriverVersion
    Status              = [string]$adapter.Status
    AdapterCompatibility = [string]$adapter.AdapterCompatibility
    PNPDeviceID         = $pnp
    ArchitectureFamily  = $architectureFamily
    ArchitectureCode    = $architectureCode
    ArchitectureSource  = $architectureSource
  }
}

$npuDevices = @()
foreach ($device in @(Get-PnpDevice -PresentOnly -Class ComputeAccelerator -ErrorAction SilentlyContinue)) {
  $driverVersion = $null
  try {
    $driverVersion = (Get-PnpDeviceProperty -InstanceId $device.InstanceId `
      -KeyName 'DEVPKEY_Device_DriverVersion' -ErrorAction Stop).Data
  } catch {
    $driverVersion = $null
  }
  $npuDevices += [pscustomobject]@{
    FriendlyName  = [string]$device.FriendlyName
    Status        = [string]$device.Status
    InstanceId    = [string]$device.InstanceId
    DriverVersion = [string]$driverVersion
  }
}

# The active NPU driver package owns the installed OpenVINO NPU compiler and
# compiler loader. Match the package by the live npu_kmd.sys version, not by a
# guessed directory name.
$npuCompiler = $null
$npuCompilerLoader = $null
$npuFirmware = @()
if ($npuDevices.Count -gt 0 -and $npuDevices[0].DriverVersion) {
  $driverVersion = [string]$npuDevices[0].DriverVersion
  $roots = @(Get-ChildItem "$env:WINDIR\System32\DriverStore\FileRepository" `
    -Directory -Filter 'npu.inf_amd64_*' -ErrorAction SilentlyContinue)
  foreach ($root in $roots) {
    $kmd = Join-Path $root.FullName 'npu_kmd.sys'
    if (-not (Test-Path -LiteralPath $kmd)) { continue }
    if ((Get-Item -LiteralPath $kmd).VersionInfo.FileVersion -ne $driverVersion) { continue }

    $compiler = Join-Path $root.FullName 'openvino_intel_npu_compiler.dll'
    $loader = Join-Path $root.FullName 'openvino_intel_npu_compiler_loader.dll'
    if (Test-Path -LiteralPath $compiler) {
      $npuCompiler = (Get-Item -LiteralPath $compiler).VersionInfo.FileVersion
    }
    if (Test-Path -LiteralPath $loader) {
      $npuCompilerLoader = (Get-Item -LiteralPath $loader).VersionInfo.FileVersion
    }
    $npuFirmware = @(Get-ChildItem (Join-Path $root.FullName 'firmware') `
      -File -Filter '*firmware.bin' -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty Name)
    break
  }
}

[pscustomobject]@{
  adapters           = $adapters
  npu                = $npuDevices
  npuCompiler        = $npuCompiler
  npuCompilerLoader  = $npuCompilerLoader
  npuFirmware        = $npuFirmware
} | ConvertTo-Json -Depth 6 -Compress
