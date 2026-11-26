#!/usr/bin/env pwsh
<#
.SYNOPSIS
Crops transparent padding from a vendor tab wordmark and downscales it to a
tab-appropriate height before it is sealed into a `nai.module.v1` package.

.DESCRIPTION
The source image is never modified. The output is a 32-bit PNG with preserved
transparency. Only fully transparent margins are removed; the artwork itself is
not re-composed or re-coloured, so the vendor remains the owner of the mark.

.PARAMETER Source
Path to the vendor-supplied PNG.

.PARAMETER Destination
Package-relative output path, e.g.
`extensions/nai.lusi.engine/1.1.3/branding/tab-artwork.png`.

.PARAMETER MaxHeight
Maximum output height in pixels. Wide, tall or DPI-heavy art is downscaled
proportionally; art that is already smaller is only cropped.

.PARAMETER AlphaThreshold
Alpha value above which a pixel counts as visible when computing the crop.
The default keeps soft outer glow while dropping the transparent canvas.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [int]$MaxHeight = 192,
    [int]$AlphaThreshold = 8
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

if ($MaxHeight -lt 16) {
    throw 'MaxHeight must be at least 16 pixels'
}

$sourcePath = (Resolve-Path -LiteralPath $Source).Path
$destinationPath = [System.IO.Path]::GetFullPath($Destination)

$image = [System.Drawing.Bitmap]::FromFile($sourcePath)
try {
    $minX = $image.Width
    $minY = $image.Height
    $maxX = -1
    $maxY = -1
    for ($x = 0; $x -lt $image.Width; $x++) {
        for ($y = 0; $y -lt $image.Height; $y++) {
            if ($image.GetPixel($x, $y).A -le $AlphaThreshold) { continue }
            if ($x -lt $minX) { $minX = $x }
            if ($x -gt $maxX) { $maxX = $x }
            if ($y -lt $minY) { $minY = $y }
            if ($y -gt $maxY) { $maxY = $y }
        }
    }
    if ($maxX -lt 0 -or $maxY -lt 0) {
        throw "Source has no pixels above the alpha threshold: $sourcePath"
    }

    $crop = New-Object System.Drawing.Rectangle(
        $minX,
        $minY,
        ($maxX - $minX + 1),
        ($maxY - $minY + 1)
    )
    $artwork = $image.Clone($crop, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        if ($artwork.Height -gt $MaxHeight) {
            $scale = $MaxHeight / $artwork.Height
            $width = [Math]::Max(1, [int][Math]::Round($artwork.Width * $scale))
            $height = [Math]::Max(1, [int][Math]::Round($artwork.Height * $scale))
            $scaled = New-Object System.Drawing.Bitmap(
                $width,
                $height,
                [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
            )
            try {
                $graphics = [System.Drawing.Graphics]::FromImage($scaled)
                try {
                    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
                    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
                    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
                    $graphics.Clear([System.Drawing.Color]::Transparent)
                    $target = New-Object System.Drawing.Rectangle(0, 0, $width, $height)
                    $graphics.DrawImage($artwork, $target)
                }
                finally {
                    $graphics.Dispose()
                }
                $artwork.Dispose()
                $artwork = $scaled
            }
            catch {
                $scaled.Dispose()
                throw
            }
        }

        $parent = Split-Path -Parent $destinationPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $artwork.Save($destinationPath, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally {
        $artwork.Dispose()
    }
}
finally {
    $image.Dispose()
}

$file = Get-Item -LiteralPath $destinationPath
$hash = (Get-FileHash -LiteralPath $destinationPath -Algorithm SHA256).Hash.ToLowerInvariant()
$outputImage = [System.Drawing.Image]::FromFile($destinationPath)
try {
    $outputWidth = $outputImage.Width
    $outputHeight = $outputImage.Height
}
finally {
    $outputImage.Dispose()
}
[pscustomobject]@{
    source = $sourcePath
    destination = $destinationPath
    width = $outputWidth
    height = $outputHeight
    bytes = $file.Length
    sha256 = $hash
} | ConvertTo-Json -Depth 2
