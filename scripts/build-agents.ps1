<#
.SYNOPSIS
    Builds native, Docker-free single-binary prism-agent executables for Windows and static Linux (musl) targets.

.DESCRIPTION
    Builds `prism-agent` in release mode and copies resulting binaries to `dist/agents/`.
    - Windows x64: native `x86_64-pc-windows-msvc` build.
    - Linux x64/ARM64: static `x86_64-unknown-linux-musl` and `aarch64-unknown-linux-musl` builds
      using `cargo` (or `cargo zigbuild` if installed for cross-compilation from Windows).

.PARAMETER SkipLinuxCross
    Only build the native Windows binary.
#>
param(
    [switch]$SkipLinuxCross
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Manifest = Join-Path $RepoRoot "src-tauri\Cargo.toml"
$OutDir = Join-Path $RepoRoot "dist\agents"

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Write-Host "==> Building prism-agent (Windows x64 native)..." -ForegroundColor Cyan
cargo build --manifest-path $Manifest --release -p prism-agent --target x86_64-pc-windows-msvc
if ($LASTEXITCODE -ne 0) { throw "Windows build failed" }

$WinSrc = Join-Path $RepoRoot "src-tauri\target\x86_64-pc-windows-msvc\release\prism-agent.exe"
$WinDst = Join-Path $OutDir "prism-agent-windows-x86_64.exe"
Copy-Item -Force $WinSrc $WinDst
Write-Host "    Saved: $WinDst" -ForegroundColor Green

if ($SkipLinuxCross) {
    exit 0
}

$HasZigbuild = $null -ne (Get-Command cargo-zigbuild -ErrorAction SilentlyContinue)
$Sysroot = (rustc --print sysroot).Trim()
$RustLld = Get-ChildItem (Join-Path $Sysroot "lib\rustlib") -Recurse -Filter "rust-lld.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
$LinuxTargets = @(
    @{ Target = "x86_64-unknown-linux-musl"; OutName = "prism-agent-linux-x86_64-musl"; Linker = "x86_64-linux-musl-gcc" },
    @{ Target = "aarch64-unknown-linux-musl"; OutName = "prism-agent-linux-aarch64-musl"; Linker = "aarch64-linux-musl-gcc" }
)

$InstalledTargets = (rustup target list --installed) -split "`n" | ForEach-Object { $_.Trim() }

foreach ($Item in $LinuxTargets) {
    $Target = $Item.Target
    if ($InstalledTargets -notcontains $Target) {
        Write-Host "==> Adding Rust target $Target..." -ForegroundColor Yellow
        rustup target add $Target
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Could not install target $Target; skipping."
            continue
        }
    }

    Write-Host "==> Building prism-agent ($Target)..." -ForegroundColor Cyan
    $TargetUpper = $Target.ToUpperInvariant().Replace("-", "_")
    $EnvLinker = "CARGO_TARGET_${TargetUpper}_LINKER"
    $EnvFlags = "CARGO_TARGET_${TargetUpper}_RUSTFLAGS"
    if ($HasZigbuild) {
        cargo zigbuild --manifest-path $Manifest --release -p prism-agent --target $Target
    } elseif ($null -ne (Get-Command $Item.Linker -ErrorAction SilentlyContinue)) {
        Set-Item -Path "Env:$EnvLinker" -Value $Item.Linker
        cargo build --manifest-path $Manifest --release -p prism-agent --target $Target
    } elseif ($RustLld) {
        Set-Item -Path "Env:$EnvLinker" -Value $RustLld
        Set-Item -Path "Env:$EnvFlags" -Value "-C linker-flavor=ld.lld -C target-feature=+crt-static -C link-self-contained=yes"
        cargo build --manifest-path $Manifest --release -p prism-agent --target $Target
    } else {
        Write-Warning "No cross-linker ($($Item.Linker), cargo-zigbuild, or rust-lld.exe) found on Windows for $Target."
        continue
    }

    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Build failed for $Target"
        continue
    }

    $Src = Join-Path $RepoRoot "src-tauri\target\$Target\release\prism-agent"
    $Dst = Join-Path $OutDir $Item.OutName
    Copy-Item -Force $Src $Dst
    Write-Host "    Saved: $Dst" -ForegroundColor Green
}
