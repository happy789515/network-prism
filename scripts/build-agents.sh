#!/usr/bin/env bash
set -euo pipefail

# Builds native, Docker-free static single-binary prism-agent releases for:
#   - x86_64-unknown-linux-musl
#   - aarch64-unknown-linux-musl
#   - x86_64-pc-windows-msvc (when cross-toolchain/xwin/cargo-xwin is available) or x86_64-pc-windows-gnu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MANIFEST="${REPO_ROOT}/src-tauri/Cargo.toml"
OUT_DIR="${REPO_ROOT}/dist/agents"

mkdir -p "${OUT_DIR}"

build_musl_target() {
  local target="$1"
  local out_name="$2"
  local linker="$3"

  if ! rustup target list --installed | grep -qx "${target}"; then
    echo "==> Installing Rust target ${target}..."
    rustup target add "${target}"
  fi

  echo "==> Building prism-agent (${target})..."
  local env_var="CARGO_TARGET_${target^^}_LINKER"
  env_var="${env_var//-/_}"

  if command -v "${linker}" >/dev/null 2>&1; then
    env "${env_var}=${linker}" RUSTFLAGS="-C target-feature=+crt-static" \
      cargo build --manifest-path "${MANIFEST}" --release -p prism-agent --target "${target}"
  elif command -v cargo-zigbuild >/dev/null 2>&1; then
    cargo zigbuild --manifest-path "${MANIFEST}" --release -p prism-agent --target "${target}"
  elif [[ "${target}" == "$(uname -m)-unknown-linux-musl" ]]; then
    RUSTFLAGS="-C target-feature=+crt-static" \
      cargo build --manifest-path "${MANIFEST}" --release -p prism-agent --target "${target}"
  else
    echo "WARN: skipping ${target} (install ${linker} or cargo-zigbuild)" >&2
    return 0
  fi

  local src="${REPO_ROOT}/src-tauri/target/${target}/release/prism-agent"
  local dst="${OUT_DIR}/${out_name}"
  cp -f "${src}" "${dst}"
  chmod +x "${dst}"
  echo "    Saved: ${dst}"
}

build_musl_target "x86_64-unknown-linux-musl" "prism-agent-linux-x86_64-musl" "x86_64-linux-musl-gcc"
build_musl_target "aarch64-unknown-linux-musl" "prism-agent-linux-aarch64-musl" "aarch64-linux-musl-gcc"

if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
  if ! rustup target list --installed | grep -qx "x86_64-pc-windows-gnu"; then
    rustup target add x86_64-pc-windows-gnu || true
  fi
  echo "==> Building prism-agent (x86_64-pc-windows-gnu)..."
  CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
    cargo build --manifest-path "${MANIFEST}" --release -p prism-agent --target x86_64-pc-windows-gnu
  cp -f "${REPO_ROOT}/src-tauri/target/x86_64-pc-windows-gnu/release/prism-agent.exe" \
    "${OUT_DIR}/prism-agent-windows-x86_64.exe"
  echo "    Saved: ${OUT_DIR}/prism-agent-windows-x86_64.exe"
fi
