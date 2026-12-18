<#
.SYNOPSIS
  Hardened release build pipeline for NAI-Lattice on Windows 11 (Home & Pro).
  Compiles `nai-lattice-guard` and `nai-fabric-host` with Rust 1.98.1 (LLVM 22.1.8)
  `--emit=llvm-bc`, transforms the LLVM bitcode through `kagura-opt.exe`
  (`-kagura-spaghetti-vm -kagura-spaghetti-all -kagura-customer-seed=nai-master-seat
  -kagura-component-id=nai.lattice.fabric -kagura-fla -kagura-bcf -kagura-sub
  -kagura-str-aes -kagura-moka`), compiles with MOKA `clang.exe` (LLVM 22.1.8),
  links `kagura_runtime.lib` via `lld-link.exe` into an isolated target directory,
  and verifies `@__nai_forensic_mark`, `@__nai_hw_ptr_mask`, encrypted strings, and
  live runtime TPM 2.0 / DPAPI self-test without touching `%LOCALAPPDATA%\NAI\Lattice`.
#>
[CmdletBinding()]
param(
    [string]$TargetDir = "C:\Users\LUKES~1.COR\AppData\Local\Temp\kilo\target-lattice",
    [string]$RustToolchain = "1.98.1-x86_64-pc-windows-msvc",
    [string]$KaguraOpt = "D:\_SATIN_AI_2\_PREMIUM\kagura\build-win-llvm22\bin\kagura-opt.exe",
    [string]$KaguraRuntimeLib = "D:\_SATIN_AI_2\_PREMIUM\kagura\build-win-llvm22\runtime\kagura_runtime.lib",
    [string]$LlvmBinDir = "D:\_SATIN_AI_2\_PREMIUM\MOKA\toolchain\llvm-22.1.8\bin",
    [string]$CustomerSeed = "nai-master-seat",
    [string]$ComponentId = "nai.lattice.fabric",
    [string]$BuildId = "nai-lattice-0.1.44-win11"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ClangExe = Join-Path $LlvmBinDir "clang.exe"
$LldLinkExe = Join-Path $LlvmBinDir "lld-link.exe"
$LlvmReadobjExe = Join-Path $LlvmBinDir "llvm-readobj.exe"
$LlvmNmExe = Join-Path $LlvmBinDir "llvm-nm.exe"
$CaptureCmd = Join-Path $PSScriptRoot "kagura-capture-linker.cmd"

foreach ($tool in @($KaguraOpt, $KaguraRuntimeLib, $ClangExe, $LldLinkExe, $LlvmReadobjExe, $LlvmNmExe, $CaptureCmd)) {
    if (-not (Test-Path -LiteralPath $tool)) {
        throw "Required Kagura/LLVM 22.1.8 artifact not found: $tool"
    }
}

# Verify Rust 1.98.1 LLVM version matches Kagura LLVM 22.1.8.
$rustcVer = (& rustup run $RustToolchain rustc --version --verbose) -join "`n"
if ($rustcVer -notmatch "LLVM version:\s*22\.1\.8") {
    throw "Toolchain $RustToolchain does not use LLVM 22.1.8:`n$rustcVer"
}
$kaguraVer = (& $KaguraOpt --version) -join "`n"
if ($kaguraVer -notmatch "LLVM version 22\.1\.8") {
    throw "kagura-opt version mismatch:`n$kaguraVer"
}

$WorkDir = Join-Path $TargetDir "kagura-work"
$OutDir = Join-Path $TargetDir "kagura-release"
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Push-Location $RepoRoot
try {
    $env:CARGO_TARGET_DIR = $TargetDir
    $ReleaseDeps = Join-Path $TargetDir "release\deps"

    if (Test-Path -LiteralPath $ReleaseDeps) {
        Get-ChildItem -LiteralPath $ReleaseDeps -Filter "libnai_lattice_guard*" -ErrorAction SilentlyContinue | Remove-Item -Force
        Get-ChildItem -LiteralPath $ReleaseDeps -Filter "nai_lattice_guard*" -ErrorAction SilentlyContinue | Remove-Item -Force
        Get-ChildItem -LiteralPath $ReleaseDeps -Filter "nai_fabric_host*" -ErrorAction SilentlyContinue | Remove-Item -Force
    }

    $CapturedRsp = Join-Path $WorkDir "nai_fabric_host.link.rsp"
    $GuardAuditJson = Join-Path $WorkDir "nai_lattice_guard.audit.json"
    $HostAuditJson = Join-Path $WorkDir "nai_fabric_host.audit.json"
    foreach ($stale in @($CapturedRsp, "$CapturedRsp.json", "$CapturedRsp.libenv", "$CapturedRsp.symbols.o", $GuardAuditJson, $HostAuditJson)) {
        if (Test-Path -LiteralPath $stale) { Remove-Item -Force -LiteralPath $stale }
    }

    Write-Host "[1/6] Building release graph & capturing exact rustc/linker invocations under $RustToolchain..."
    $env:KAGURA_CAPTURED_RSP = $CapturedRsp
    $env:KAGURA_REAL_LINKER = $LldLinkExe

    $cargoVerboseLines = & rustup run $RustToolchain cargo rustc --release -p nai-fabric-host --bin nai-fabric-host -v `
        --target-dir $TargetDir `
        --config 'profile.release.lto="off"' `
        --config 'profile.release.codegen-units=1' `
        -- --emit=llvm-bc,link -C "linker=$CaptureCmd" 2>&1
    $cargoExit = $LASTEXITCODE
    Remove-Item Env:KAGURA_CAPTURED_RSP -ErrorAction SilentlyContinue
    Remove-Item Env:KAGURA_REAL_LINKER -ErrorAction SilentlyContinue

    $guardRustcCmd = $null
    foreach ($lineObj in $cargoVerboseLines) {
        $lineStr = "$lineObj"
        if ($lineStr -match 'Running `([^`]*rustc[^`]*--crate-name nai_lattice_guard[^`]*)`') {
            $guardRustcCmd = $Matches[1]
        } elseif ($lineStr -notmatch '^\s*(Fresh|Dirty|Running `)') {
            Write-Host $lineStr
        }
    }
    if ($cargoExit -ne 0) {
        throw "cargo rustc failed for nai-fabric-host (exit $cargoExit)"
    }
    if (-not $guardRustcCmd) {
        throw "Did not capture verbose rustc invocation for nai_lattice_guard"
    }

    Write-Host "[2/6] Emitting exact-metadata LLVM 22.1.8 bitcode for nai-lattice-guard..."
    $GuardBcPath = Join-Path $WorkDir "nai_lattice_guard.exact.bc"
    if (Test-Path -LiteralPath $GuardBcPath) { Remove-Item -Force -LiteralPath $GuardBcPath }

    $rawTokens = [regex]::Matches($guardRustcCmd, '(?:[^\s"]+|"[^"]*")+') | ForEach-Object {
        $_.Value.Replace('"', '')
    }
    $startIdx = -1
    for ($i = 0; $i -lt $rawTokens.Count; $i++) {
        if ($rawTokens[$i] -eq '--crate-name') {
            $startIdx = $i
            break
        }
    }
    if ($startIdx -lt 0) {
        throw "Could not locate --crate-name in captured rustc command: $guardRustcCmd"
    }
    $rustcArgs = New-Object System.Collections.Generic.List[string]
    for ($i = $startIdx; $i -lt $rawTokens.Count; $i++) {
        $arg = $rawTokens[$i]
        if ($arg -like '--emit=*') { continue }
        if ($arg -like '--error-format=*') { continue }
        if ($arg -like '--json=*') { continue }
        $rustcArgs.Add($arg)
    }
    $rustcArgs.Add("--emit=llvm-bc=$GuardBcPath")

    & rustup run $RustToolchain rustc @rustcArgs
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $GuardBcPath)) {
        throw "rustc --emit=llvm-bc failed for nai-lattice-guard (exit $LASTEXITCODE)"
    }

    Write-Host "[3/6] Running kagura-opt (-kagura-spaghetti-vm + outer Matryoshka passes) on nai_lattice_guard.exact.bc..."
    $GuardHardenedLl = Join-Path $WorkDir "nai_lattice_guard.kagura.ll"
    $GuardObj = Join-Path $WorkDir "nai_lattice_guard.kagura.obj"

    & $KaguraOpt `
        -S `
        -kagura-standalone `
        -kagura-spaghetti-vm `
        -kagura-spaghetti-all `
        "-kagura-customer-seed=$CustomerSeed" `
        "-kagura-component-id=$ComponentId" `
        "-kagura-build-id=$BuildId" `
        -kagura-fla `
        -kagura-bcf `
        -kagura-sub `
        -kagura-str-aes `
        -kagura-string-aggressive `
        -kagura-moka `
        -kagura-audit `
        "-kagura-audit-out=$GuardAuditJson" `
        $GuardBcPath `
        -o $GuardHardenedLl
    if ($LASTEXITCODE -ne 0) {
        throw "kagura-opt failed on nai_lattice_guard.exact.bc (exit $LASTEXITCODE)"
    }

    $guardIrText = Get-Content -LiteralPath $GuardHardenedLl -Raw
    $guardVmCount = ([regex]::Matches($guardIrText, '@__nai_vm_bc_[0-9a-f]+\s*=')).Count
    if ($guardVmCount -le 0) {
        throw "SpaghettiVMPass virtualized 0 functions in nai-lattice-guard!"
    }
    if ($guardIrText -notmatch '@__nai_forensic_mark\s*=') {
        throw "@__nai_forensic_mark missing from nai_lattice_guard.kagura.ll!"
    }

    & $ClangExe `
        --target=x86_64-pc-windows-msvc `
        -O2 `
        -fms-runtime-lib=static `
        -x ir `
        -Xclang -disable-llvm-passes `
        -c $GuardHardenedLl `
        -o $GuardObj
    if ($LASTEXITCODE -ne 0) {
        throw "clang.exe failed compiling nai_lattice_guard.kagura.ll (exit $LASTEXITCODE)"
    }

    $HostBc = Get-ChildItem -LiteralPath $ReleaseDeps -Filter "nai_fabric_host*.bc" |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $HostBc) {
        throw "Failed to locate emitted nai_fabric_host*.bc in $ReleaseDeps"
    }

    # Discover exact Rust v0 mangled hardware_guard text symbols in nai_fabric_host.bc so -kagura-allow matches them 1:1
    $hostAllowList = New-Object System.Collections.Generic.List[string]
    $hostAllowList.Add("nai_get_hw_ptr_mask")
    $hostAllowList.Add("nai_lattice_verify_fabric_lease")
    $hostAllowList.Add("__nai_spaghetti_interp_*")
    $nmLines = & $LlvmNmExe --defined-only $HostBc.FullName
    foreach ($nmLine in $nmLines) {
        $s = "$nmLine".Trim()
        if ($s -match '\s+[Tt]\s+([^\s]*hardware_guard[^\s]*)$') {
            $sym = $Matches[1]
            if (-not $hostAllowList.Contains($sym)) {
                $hostAllowList.Add($sym)
            }
        }
    }
    $hostAllowArg = "-kagura-allow=" + ($hostAllowList -join ",")

    Write-Host "[4/6] Running kagura-opt (-kagura-spaghetti-vm + outer Matryoshka passes) on $($HostBc.Name)..."
    $HostHardenedLl = Join-Path $WorkDir "nai_fabric_host.kagura.ll"
    $HostObj = Join-Path $WorkDir "nai_fabric_host.kagura.obj"

    & $KaguraOpt `
        -S `
        -kagura-standalone `
        -kagura-spaghetti-vm `
        -kagura-spaghetti-all `
        "-kagura-customer-seed=$CustomerSeed" `
        "-kagura-component-id=$ComponentId" `
        "-kagura-build-id=$BuildId" `
        -kagura-fla `
        -kagura-bcf `
        -kagura-sub `
        -kagura-str-aes `
        -kagura-moka `
        $hostAllowArg `
        $HostBc.FullName `
        -o $HostHardenedLl
    if ($LASTEXITCODE -ne 0) {
        throw "kagura-opt failed on nai_fabric_host.bc (exit $LASTEXITCODE)"
    }

    # Ensure @__nai_hw_ptr_mask in nai_fabric_host uses IMAGE_COMDAT_SELECT_ANY ($__nai_hw_ptr_mask = comdat any)
    # so it unifies 1:1 with SpaghettiVMPass's linkonce_odr COMDAT in nai_lattice_guard.kagura.obj.
    $hostIrText = Get-Content -LiteralPath $HostHardenedLl -Raw
    $hostVmCount = ([regex]::Matches($hostIrText, '@__nai_vm_bc_[0-9a-f]+\s*=')).Count
    if (-not $hostIrText.Contains('$__nai_hw_ptr_mask = comdat any')) {
        $hostIrText = $hostIrText.Replace(
            '$__nai_forensic_mark = comdat any',
            ('$__nai_forensic_mark = comdat any' + "`n" + '$__nai_hw_ptr_mask = comdat any')
        )
        $hostIrText = $hostIrText.Replace(
            '@__nai_hw_ptr_mask = local_unnamed_addr global [8 x i8] zeroinitializer, align 8',
            '@__nai_hw_ptr_mask = linkonce_odr dso_local local_unnamed_addr global [8 x i8] zeroinitializer, comdat, align 8'
        )
        Set-Content -LiteralPath $HostHardenedLl -Value $hostIrText -Encoding utf8NoBOM
    }

    & $ClangExe `
        --target=x86_64-pc-windows-msvc `
        -O2 `
        -fms-runtime-lib=static `
        -x ir `
        -Xclang -disable-llvm-passes `
        -c $HostHardenedLl `
        -o $HostObj
    if ($LASTEXITCODE -ne 0) {
        throw "clang.exe failed compiling nai_fabric_host.kagura.ll (exit $LASTEXITCODE)"
    }

    Write-Host "[5/6] Linking hardened nai-fabric-host.exe via lld-link.exe + kagura_runtime.lib..."
    $HardenedExe = Join-Path $OutDir "nai-fabric-host.exe"
    $RewrittenRsp = Join-Path $WorkDir "nai_fabric_host.kagura.rsp"

    if (Test-Path -LiteralPath $CapturedRsp) {
        $rspBytes = [System.IO.File]::ReadAllBytes($CapturedRsp)
        if ($rspBytes.Length -ge 2 -and $rspBytes[0] -eq 0xFF -and $rspBytes[1] -eq 0xFE) {
            $rspText = [System.Text.Encoding]::Unicode.GetString($rspBytes, 2, $rspBytes.Length - 2)
        } elseif ($rspBytes.Length -ge 4 -and $rspBytes[1] -eq 0 -and $rspBytes[3] -eq 0) {
            $rspText = [System.Text.Encoding]::Unicode.GetString($rspBytes)
        } else {
            $rspText = [System.Text.Encoding]::UTF8.GetString($rspBytes)
        }
        $rawLines = $rspText -split "`r?`n"
    } elseif (Test-Path -LiteralPath "$CapturedRsp.json") {
        $rawLines = @(Get-Content -LiteralPath "$CapturedRsp.json" -Raw | ConvertFrom-Json)
    } else {
        throw "Linker response file was not captured at $CapturedRsp"
    }

    $filtered = New-Object System.Collections.Generic.List[string]
    $replacedHostObj = $false
    $replacedGuardLib = $false

    foreach ($line in $rawLines) {
        $trimmed = $line.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
        $unquoted = $trimmed.Trim('"')

        # Preserve captured symbols.o and allocator shim .rcgu.o before rustc deletes temporaries.
        if ($unquoted -match '[\\/]rustc[^\\/]+[\\/]symbols\.o$') {
            if (Test-Path -LiteralPath "$CapturedRsp.symbols.o") {
                $filtered.Add("`"$CapturedRsp.symbols.o`"")
            }
            continue
        }
        if ($unquoted -match '(^|[\\/])nai_fabric_host\.[0-9a-z]+\.rcgu\.o$') {
            if (Test-Path -LiteralPath "$CapturedRsp.alloc.o") {
                $filtered.Add("`"$CapturedRsp.alloc.o`"")
            }
            continue
        }
        # Replace primary nai_fabric_host CGU object while keeping the separate allocator shim object.
        if ($unquoted -match '(^|[\\/])nai_fabric_host\.nai_fabric_host\..*\.rcgu\.o$') {
            if (-not $replacedHostObj) {
                $filtered.Add("`"$HostObj`"")
                $replacedHostObj = $true
            }
            continue
        }
        # Replace un-obfuscated libnai_lattice_guard-*.rlib with Kagura-hardened object.
        if ($unquoted -match '(^|[\\/])libnai_lattice_guard-[0-9a-f]+\.rlib$') {
            if (-not $replacedGuardLib) {
                $filtered.Add("`"$GuardObj`"")
                $replacedGuardLib = $true
            }
            continue
        }
        if ($unquoted -match '^/OUT:') { continue }
        if ($unquoted -match '^/PDB:') { continue }
        $filtered.Add($trimmed)
    }

    if (-not $replacedHostObj) {
        throw "Did not match primary nai_fabric_host CGU object in linker response file"
    }
    if (-not $replacedGuardLib) {
        throw "Did not match libnai_lattice_guard-*.rlib in linker response file"
    }

    $filtered.Add("`"$KaguraRuntimeLib`"")
    $filtered.Add("ncrypt.lib")
    $filtered.Add("crypt32.lib")
    $filtered.Add("bcrypt.lib")
    $filtered.Add("advapi32.lib")
    $filtered.Add("ws2_32.lib")
    $filtered.Add("imagehlp.lib")
    $filtered.Add("`"/EXPORT:__nai_forensic_mark,DATA`"")
    $filtered.Add("`"/OUT:$HardenedExe`"")

    Set-Content -LiteralPath $RewrittenRsp -Value $filtered -Encoding utf8NoBOM
    if (Test-Path -LiteralPath "$CapturedRsp.libenv") {
        $env:LIB = Get-Content -LiteralPath "$CapturedRsp.libenv" -Raw
    }
    & $LldLinkExe "@$RewrittenRsp"
    if ($LASTEXITCODE -ne 0) {
        throw "lld-link.exe failed linking hardened nai-fabric-host.exe (exit $LASTEXITCODE)"
    }

    Write-Host "[6/6] Verifying string encryption, PE exports (@__nai_hw_ptr_mask + @__nai_forensic_mark), and live runtime --guard-self-test..."
    $guardPlainBytes = [System.IO.File]::ReadAllBytes($GuardBcPath)
    $guardObjBytes = [System.IO.File]::ReadAllBytes($GuardObj)
    $exeBytes = [System.IO.File]::ReadAllBytes($HardenedExe)
    $exeSha256 = (Get-FileHash -LiteralPath $HardenedExe -Algorithm SHA256).Hash.ToLowerInvariant()

    $guardObjAscii = [System.Text.Encoding]::ASCII.GetString($guardObjBytes)
    $exeAscii = [System.Text.Encoding]::ASCII.GetString($exeBytes)

    $sensitiveLiterals = @(
        "Microsoft Platform Crypto Provider",
        "NAI.Lattice.DeviceKey.v1",
        "nai.lattice.seal.kek.v1::hardware-bound-commercial-guard"
    )
    foreach ($secret in $sensitiveLiterals) {
        if ($guardObjAscii.Contains($secret)) {
            throw "Plaintext literal '$secret' leaked unencrypted in nai_lattice_guard.kagura.obj!"
        }
        if ($exeAscii.Contains($secret)) {
            throw "Plaintext literal '$secret' leaked unencrypted in final hardened nai-fabric-host.exe!"
        }
    }

    $exportsOut = (& $LlvmReadobjExe --coff-exports $HardenedExe) -join "`n"
    if ($exportsOut -notmatch "__nai_hw_ptr_mask") {
        throw "__nai_hw_ptr_mask missing from PE export directory of $HardenedExe"
    }
    if ($exportsOut -notmatch "__nai_forensic_mark") {
        throw "__nai_forensic_mark missing from PE export directory of $HardenedExe"
    }

    $SelfTestJsonPath = Join-Path $WorkDir "self-test-result.json"
    if (Test-Path -LiteralPath $SelfTestJsonPath) { Remove-Item -Force -LiteralPath $SelfTestJsonPath }
    & $HardenedExe --guard-self-test $SelfTestJsonPath | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Hardened nai-fabric-host.exe --guard-self-test failed with exit code $LASTEXITCODE"
    }
    $selfTest = Get-Content -LiteralPath $SelfTestJsonPath -Raw | ConvertFrom-Json
    if (-not $selfTest.ok -or -not $selfTest.dpapi_roundtrip -or -not $selfTest.nlse_aead_roundtrip -or -not $selfTest.hw_ptr_mask_nonzero) {
        throw "Self-test reported unexpected payload: $($selfTest | ConvertTo-Json -Compress)"
    }

    $summary = [ordered]@{
        ok                         = $true
        rustToolchain              = $RustToolchain
        llvmVersion                = "22.1.8"
        customerSeed               = $CustomerSeed
        componentId                = $ComponentId
        hardenedBinary             = $HardenedExe
        binarySizeBytes            = (Get-Item -LiteralPath $HardenedExe).Length
        sha256                     = $exeSha256
        guardObjectBytes           = $guardObjBytes.Length
        guardBitcodeBytes          = $guardPlainBytes.Length
        guardSpaghettiVmFunctions  = $guardVmCount
        hostSpaghettiVmFunctions   = $hostVmCount
        totalSpaghettiVmFunctions  = ($guardVmCount + $hostVmCount)
        stringsEncryptedVerified   = $true
        exportedHwPtrMaskVerified  = $true
        exportedForensicMarkVerified = $true
        runtimeSelfTest            = $selfTest
    }
    $summaryJson = $summary | ConvertTo-Json -Depth 6
    Set-Content -LiteralPath (Join-Path $OutDir "kagura-build-receipt.json") -Value $summaryJson -Encoding utf8NoBOM
    Write-Output $summaryJson
} finally {
    Pop-Location
}
