#Requires -Version 7.0
<#
.SYNOPSIS
  Installs a sealed nai.module.v1 package into the per-user Lattice extension root.

.DESCRIPTION
  This is the product-installer / NAI OS half of the extension contract. The
  Lattice dashboard never mutates package files. Installation is staging +
  digest verification + atomic directory move, so a running host either sees
  the previous complete package or the new complete package.

  A package must be sealed first:
    node scripts/extensions/seal-extension.mjs --all

.EXAMPLE
  ./scripts/extensions/install-extension.ps1 -All
  ./scripts/extensions/install-extension.ps1 -Package extensions/nai.lusi.engine/1.0.0
#>
[CmdletBinding(DefaultParameterSetName = 'Single')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Single')]
    [string]$Package,

    [Parameter(Mandatory, ParameterSetName = 'All')]
    [switch]$All,

    [string]$Root = (Join-Path $env:LOCALAPPDATA 'NAI\Lattice\extensions'),

    [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Get-Sha256Hex {
    param([Parameter(Mandatory)][string]$Path)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        try {
            $digest = $sha.ComputeHash($stream)
            return ([System.BitConverter]::ToString($digest)).Replace('-', '').ToLowerInvariant()
        }
        finally {
            $stream.Dispose()
        }
    }
    finally {
        $sha.Dispose()
    }
}

function Resolve-PackageDirectories {
    if ($All) {
        $extensionsRoot = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'extensions'
        if (-not (Test-Path -LiteralPath $extensionsRoot)) {
            throw "extensions directory not found: $extensionsRoot"
        }
        $found = @()
        foreach ($idDir in Get-ChildItem -LiteralPath $extensionsRoot -Directory) {
            foreach ($versionDir in Get-ChildItem -LiteralPath $idDir.FullName -Directory) {
                if (Test-Path -LiteralPath (Join-Path $versionDir.FullName 'module.json')) {
                    $found += $versionDir.FullName
                }
            }
        }
        return $found
    }
    return @((Resolve-Path -LiteralPath $Package).Path)
}

function Test-InstalledMatches {
    param(
        [Parameter(Mandatory)][string]$Target,
        [Parameter(Mandatory)][string]$ManifestPath,
        [Parameter(Mandatory)][string]$SignaturePath,
        [Parameter(Mandatory)][hashtable]$Declared
    )
    $targetManifest = Join-Path $Target 'module.json'
    $targetSignature = Join-Path $Target 'module.sig'
    if (-not (Test-Path -LiteralPath $targetManifest) -or -not (Test-Path -LiteralPath $targetSignature)) {
        return $false
    }
    if ((Get-Sha256Hex $targetManifest) -ne (Get-Sha256Hex $ManifestPath)) { return $false }
    if ((Get-Sha256Hex $targetSignature) -ne (Get-Sha256Hex $SignaturePath)) { return $false }
    foreach ($relative in $Declared.Keys) {
        $installed = Join-Path $Target ($relative.Replace('/', [IO.Path]::DirectorySeparatorChar))
        if (-not (Test-Path -LiteralPath $installed)) { return $false }
        if ((Get-Sha256Hex $installed) -ne $Declared[$relative]) { return $false }
    }
    return $true
}

function Install-One {
    param([Parameter(Mandatory)][string]$PackageDirectory)

    $manifestPath = Join-Path $PackageDirectory 'module.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "module.json not found: $manifestPath"
    }
    $signaturePath = Join-Path $PackageDirectory 'module.sig'
    if (-not (Test-Path -LiteralPath $signaturePath)) {
        throw "module.sig not found: $signaturePath (run sign-extension.mjs; unsigned packages are not installable)"
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($manifest.schema -ne 'nai.module.v1') {
        throw "$manifestPath schema must be nai.module.v1"
    }
    if ($manifest.id -notmatch '^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$') {
        throw "$manifestPath has an invalid module id"
    }
    if ($manifest.version -notmatch '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$') {
        throw "$manifestPath has an invalid semver version"
    }
    $declared = @{}
    if ($null -eq $manifest.integrity -or $manifest.integrity.algorithm -ne 'sha256') {
        throw "$manifestPath integrity.algorithm must be sha256"
    }
    foreach ($property in $manifest.integrity.files.PSObject.Properties) {
        $declared[$property.Name] = [string]$property.Value
    }
    if ($declared.Count -eq 0) {
        throw "$manifestPath has no integrity files; run seal-extension.mjs first"
    }
    if (-not $declared.ContainsKey([string]$manifest.entry)) {
        throw "$manifestPath entry is not covered by integrity.files"
    }

    $files = Get-ChildItem -LiteralPath $PackageDirectory -Recurse -File |
        Where-Object { $_.Name -ne 'module.json' -and $_.Name -ne 'module.sig' }
    foreach ($file in $files) {
        $relative = [System.IO.Path]::GetRelativePath($PackageDirectory, $file.FullName).Replace('\', '/')
        if (-not $declared.ContainsKey($relative)) {
            throw "unsealed file in package: $relative (run seal-extension.mjs)"
        }
        $actual = Get-Sha256Hex -Path $file.FullName
        if ($actual -ne $declared[$relative]) {
            throw "digest mismatch for $relative (run seal-extension.mjs)"
        }
    }
    foreach ($relative in $declared.Keys) {
        $source = Join-Path $PackageDirectory ($relative.Replace('/', [System.IO.Path]::DirectorySeparatorChar))
        if (-not (Test-Path -LiteralPath $source)) {
            throw "declared file is missing: $relative"
        }
    }

    $target = Join-Path (Join-Path $Root ([string]$manifest.id)) ([string]$manifest.version)
    if ((Test-Path -LiteralPath $target) -and (Test-InstalledMatches -Target $target -ManifestPath $manifestPath -SignaturePath $signaturePath -Declared $declared)) {
        return [pscustomobject]@{
            id      = [string]$manifest.id
            version = [string]$manifest.version
            root    = $Root
            target  = $target
            files   = $declared.Count
            status  = 'already-installed'
        }
    }
    if ((Test-Path -LiteralPath $target) -and -not $Force) {
        throw "already installed with different bytes: $target (use -Force to replace it)"
    }

    New-Item -ItemType Directory -Path $Root -Force | Out-Null
    $staging = Join-Path $Root ('.staging-' + [string]$manifest.id + '-' + [string]$manifest.version + '-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    try {
        foreach ($file in $files) {
            $relative = [System.IO.Path]::GetRelativePath($PackageDirectory, $file.FullName)
            $destination = Join-Path $staging $relative
            $destinationDir = Split-Path -Parent $destination
            if (-not (Test-Path -LiteralPath $destinationDir)) {
                New-Item -ItemType Directory -Path $destinationDir -Force | Out-Null
            }
            Copy-Item -LiteralPath $file.FullName -Destination $destination -Force
            $stagedDigest = Get-Sha256Hex -Path $destination
            $declaredKey = $relative.Replace('\', '/')
            if ($stagedDigest -ne $declared[$declaredKey]) {
                throw "staged digest mismatch for $declaredKey"
            }
        }
        # The manifest is the install-time trust root; the detached publisher
        # signature is verified by the host against its trust store. Neither is
        # self-hashed inside integrity.files.
        Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $staging 'module.json') -Force
        Copy-Item -LiteralPath $signaturePath -Destination (Join-Path $staging 'module.sig') -Force
        $targetParent = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $targetParent)) {
            New-Item -ItemType Directory -Path $targetParent -Force | Out-Null
        }
        $backup = $null
        if (Test-Path -LiteralPath $target) {
            $backup = Join-Path $Root ('.backup-' + [string]$manifest.id + '-' + [string]$manifest.version + '-' + [guid]::NewGuid().ToString('N'))
            Move-Item -LiteralPath $target -Destination $backup
        }
        try {
            Move-Item -LiteralPath $staging -Destination $target
            if ($null -ne $backup -and (Test-Path -LiteralPath $backup)) {
                Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        catch {
            if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $target)) {
                Move-Item -LiteralPath $backup -Destination $target
            }
            throw
        }
    }
    catch {
        if (Test-Path -LiteralPath $staging) {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
        }
        throw
    }

    return [pscustomobject]@{
        id      = [string]$manifest.id
        version = [string]$manifest.version
        root    = $Root
        target  = $target
        files   = $declared.Count
        status  = 'installed'
    }
}

$results = @()
foreach ($directory in Resolve-PackageDirectories) {
    $results += Install-One -PackageDirectory $directory
}
$results | ConvertTo-Json -Depth 4
