#requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $PerspectiveDist,

    [Parameter(Mandatory = $true)]
    [string] $OutDir
)

$ErrorActionPreference = 'Stop'

$draft = Split-Path -Parent $PSScriptRoot
$extensions = Split-Path -Parent (Split-Path -Parent $draft)
$repo = Split-Path -Parent $extensions

if (-not (Test-Path -LiteralPath $PerspectiveDist -PathType Container)) {
    throw "PerspectiveDist is not a directory: $PerspectiveDist"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $OutDir 'vendor/perspective') | Out-Null

Copy-Item -LiteralPath (Join-Path $draft 'index.html') -Destination $OutDir
Copy-Item -LiteralPath (Join-Path $draft 'app.css') -Destination $OutDir
Copy-Item -LiteralPath (Join-Path $draft 'viewer.js') -Destination $OutDir
Copy-Item -LiteralPath (Join-Path $repo 'packages/lattice-extension-sdk/nai-module-sdk.v1.js') `
    -Destination (Join-Path $OutDir 'sdk.js')
Copy-Item -Path (Join-Path $PerspectiveDist '*') `
    -Destination (Join-Path $OutDir 'vendor/perspective') -Recurse -Force

$required = @(
    'vendor/perspective/perspective.js',
    'vendor/perspective/perspective-viewer.js',
    'vendor/perspective/perspective-viewer.css'
)
foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $OutDir $relative))) {
        throw "Perspective runtime is incomplete: missing $relative"
    }
}

$manifest = Get-Content -LiteralPath (Join-Path $draft 'module.template.json') -Raw |
    ConvertFrom-Json
$manifest.version = '1.0.0'

$hashes = [ordered]@{}
$files = Get-ChildItem -LiteralPath $OutDir -Recurse -File |
    Where-Object { $_.Name -notin @('module.json', 'module.sig') } |
    Sort-Object FullName
foreach ($file in $files) {
    $relative = [IO.Path]::GetRelativePath($OutDir, $file.FullName).Replace('\', '/')
    $hashes[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
}
$manifest.integrity.files = $hashes

$manifestJson = $manifest | ConvertTo-Json -Depth 30
Set-Content -LiteralPath (Join-Path $OutDir 'module.json') -Value $manifestJson -Encoding utf8NoBOM

Write-Host "Staged draft package at $OutDir"
Write-Host "Files hashed: $($hashes.Count)"
Write-Host ''
Write-Host 'Not executed. Owner/CTO actions:'
Write-Host "  node scripts/extensions/seal-extension.mjs --package $OutDir"
Write-Host "  node scripts/extensions/sign-extension.mjs --package $OutDir --key .cert/extensions/<key>.pem --key-id <key-id>"
Write-Host "  pwsh scripts/extensions/install-extension.ps1 -Package $OutDir"
