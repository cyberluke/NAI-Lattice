$ErrorActionPreference = "Stop"
if ($env:KAGURA_CAPTURED_RSP) {
    $joined = $args -join " "
    if ($joined -match "nai_fabric_host" -or ($args.Count -eq 1 -and $args[0].StartsWith("@"))) {
        $foundRsp = $false
        foreach ($a in $args) {
            if ($a.StartsWith("@")) {
                $rspFile = $a.Substring(1).Trim('"')
                if (Test-Path -LiteralPath $rspFile) {
                    Copy-Item -LiteralPath $rspFile -Destination $env:KAGURA_CAPTURED_RSP -Force
                    $foundRsp = $true
                    $rspBytes = [System.IO.File]::ReadAllBytes($rspFile)
                    if ($rspBytes.Length -ge 2 -and $rspBytes[0] -eq 0xFF -and $rspBytes[1] -eq 0xFE) {
                        $rspText = [System.Text.Encoding]::Unicode.GetString($rspBytes, 2, $rspBytes.Length - 2)
                    } elseif ($rspBytes.Length -ge 4 -and $rspBytes[1] -eq 0 -and $rspBytes[3] -eq 0) {
                        $rspText = [System.Text.Encoding]::Unicode.GetString($rspBytes)
                    } else {
                        $rspText = [System.Text.Encoding]::UTF8.GetString($rspBytes)
                    }
                    foreach ($line in ($rspText -split "`r?`n")) {
                        $p = $line.Trim().Trim('"')
                        if ($p -match '[\\/]rustc[^\\/]+[\\/]symbols\.o$' -and (Test-Path -LiteralPath $p)) {
                            Copy-Item -LiteralPath $p -Destination "$($env:KAGURA_CAPTURED_RSP).symbols.o" -Force
                        } elseif ($p -match '(^|[\\/])nai_fabric_host\.[0-9a-z]+\.rcgu\.o$' -and (Test-Path -LiteralPath $p)) {
                            Copy-Item -LiteralPath $p -Destination "$($env:KAGURA_CAPTURED_RSP).alloc.o" -Force
                        }
                    }
                }
            }
        }
        if (-not $foundRsp) {
            $args | ConvertTo-Json -Compress | Set-Content -LiteralPath "$($env:KAGURA_CAPTURED_RSP).json" -Encoding utf8NoBOM
        }
        if ($env:LIB) {
            Set-Content -LiteralPath "$($env:KAGURA_CAPTURED_RSP).libenv" -Value $env:LIB -Encoding utf8NoBOM -NoNewline
        }
    }
}
$realLinker = if ($env:KAGURA_REAL_LINKER) { $env:KAGURA_REAL_LINKER } else { "lld-link.exe" }
& $realLinker @args
exit $LASTEXITCODE
