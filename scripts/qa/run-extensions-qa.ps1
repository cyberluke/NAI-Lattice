#Requires -Version 7.0
<#
.SYNOPSIS
  Runs an isolated Lattice host instance that serves the installed extensions.

.DESCRIPTION
  Uses a temporary LOCALAPPDATA and NAI_LATTICE_INSTANCE so the production host
  (pipe, ledger, endpoint.json, port 8787) is never touched. The installed
  extension root is passed explicitly, because LOCALAPPDATA is relocated.

  The host is only started; stop it with Ctrl+C / the background process tool.
#>
[CmdletBinding()]
param(
    [string]$Exe = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'target\release\nai-fabric-host.exe'),
    [string]$ExtensionsRoot = (Join-Path $env:LOCALAPPDATA 'NAI\Lattice\extensions'),
    [string]$Instance = 'extqa',
    [int]$Port = 8799,
    [string]$DataRoot = (Join-Path ([System.IO.Path]::GetTempPath()) 'nai-lattice-extqa'),
    # Explicit trusted CSP origin for a reverse proxy/QA page. The host never
    # derives the extension CSP origin from the incoming Host header.
    [string]$PublicOrigin = ''
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Exe)) {
    throw "host binary not found: $Exe (build with cargo build --release -p nai-fabric-host)"
}
if (-not (Test-Path -LiteralPath $ExtensionsRoot)) {
    throw "extensions root not found: $ExtensionsRoot (run scripts/extensions/install-extension.ps1 -All)"
}
New-Item -ItemType Directory -Path $DataRoot -Force | Out-Null

$env:NAI_LATTICE_EXTENSIONS_DIR = (Resolve-Path -LiteralPath $ExtensionsRoot).Path
$env:LOCALAPPDATA = $DataRoot
$env:NAI_LATTICE_INSTANCE = $Instance
$env:HELLDESK_CTRL_PORT = [string]$Port
if ($PublicOrigin) {
    $env:NAI_LATTICE_PUBLIC_ORIGIN = $PublicOrigin
} else {
    Remove-Item Env:\NAI_LATTICE_PUBLIC_ORIGIN -ErrorAction SilentlyContinue
}

Write-Host "isolated lattice host: instance=$Instance port=$Port data=$DataRoot"
Write-Host "extensions root: $env:NAI_LATTICE_EXTENSIONS_DIR"
& $Exe
