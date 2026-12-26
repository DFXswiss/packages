#!/usr/bin/env bash
# Builds shrincs.wasm from waystone_shrincs.c and the unchanged shrincs-c sources in vendor/, and writes
# src/shrincs/shrincs-wasm.ts (the module as base64 with its SHA-256), so the package carries the module itself and
# loads nothing from the network.
#
#   bash packages/waystone/shrincs/build-wasm.sh           build and write src/shrincs/shrincs-wasm.ts
#   bash packages/waystone/shrincs/build-wasm.sh --check   build and fail unless the result equals the committed module
#
# Reproducible: the compiler is the wasi-sdk 25.0 release (clang 19 and wasi-libc), downloaded once into
# $WASI_SDK_CACHE (default ~/.cache/waystone-wasi-sdk) and checked against the SHA-256 pinned below; the flags fix the
# optimisation, strip every path and name section, and the output depends on nothing of the build machine. x86-64 and
# arm64 Linux hosts produce the same bytes. Needs bash, curl, tar, sha256sum and node.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "${HERE}/.." && pwd)"
OUT_TS="${PKG}/src/shrincs/shrincs-wasm.ts"
CHECK=0
[[ "${1:-}" == "--check" ]] && CHECK=1

WASI_SDK_VERSION=25.0
case "$(uname -m)" in
  x86_64) WASI_ARCH=x86_64-linux; WASI_SHA256=52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c ;;
  aarch64 | arm64) WASI_ARCH=arm64-linux; WASI_SHA256=47fccad8b2498f2239e05e1115c3ffc652bf37e7de2f88fb64b2d663c976ce2d ;;
  *) echo "build-wasm: unsupported host $(uname -m)" >&2; exit 1 ;;
esac
# The stack lies first in linear memory, so the caller can wipe it completely after every call.
STACK_BYTES=1048576

# The vendored sources, byte for byte shrincs-c at 21Fruits/shrincs-c@34992dc17533c29c7f61d58eebd37ee740e4ab3a.
(cd "${HERE}/vendor/shrincs-c" && sha256sum -c --quiet) <<'SUMS'
28d25e0b49e69ace9d56fd9d54e11de5fd4fa3e75eabc7399ca059778ba00512  LICENSE
3f078b4a5f11d376f66edf5af92c53546601acf69e5247b3456adaa9948cf1d8  sha256.c
dc4bf6829c67ff94c942d8801d5123e53d4c7e9f65f2d884a18ceb1c490defcf  sha256.h
7c3386c242922196e376435c30366aed97676f3bbc6129cfb7260eb4396bce91  shrincs.c
64a1f919ce0c40412b83c955639f21f92da813cfecf5fcab94ed39e7c6b6a1f3  shrincs.h
SUMS

CACHE="${WASI_SDK_CACHE:-${HOME}/.cache/waystone-wasi-sdk}"
SDK="${CACHE}/wasi-sdk-${WASI_SDK_VERSION}-${WASI_ARCH}"
if [[ ! -x "${SDK}/bin/clang" ]]; then
  mkdir -p "${CACHE}"
  TARBALL="${CACHE}/wasi-sdk-${WASI_SDK_VERSION}-${WASI_ARCH}.tar.gz"
  curl -sfL -o "${TARBALL}" \
    "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_VERSION%%.*}/wasi-sdk-${WASI_SDK_VERSION}-${WASI_ARCH}.tar.gz"
  echo "${WASI_SHA256}  ${TARBALL}" | sha256sum -c --quiet
  tar -xzf "${TARBALL}" -C "${CACHE}"
  rm -f "${TARBALL}"
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
cp -R "${HERE}/vendor" "${HERE}/waystone_shrincs.c" "${WORK}/"
(
  cd "${WORK}"
  "${SDK}/bin/clang" --target=wasm32-wasip1 --sysroot="${SDK}/share/wasi-sysroot" \
    -std=c99 -O2 -Wall -Wextra -Werror -DWS_STACK_BYTES="${STACK_BYTES}" \
    -ffile-prefix-map="${WORK}"=. -fno-ident \
    -nostartfiles -Wl,--no-entry -Wl,--stack-first -Wl,-z,stack-size="${STACK_BYTES}" \
    -Wl,--initial-memory=2097152 -Wl,--max-memory=2097152 -Wl,--strip-all -Wl,--export-memory \
    waystone_shrincs.c vendor/shrincs-c/shrincs.c vendor/shrincs-c/sha256.c -o shrincs.wasm
)

node "${HERE}/embed-wasm.mjs" "${WORK}/shrincs.wasm" "${WORK}/shrincs-wasm.ts"
"${PKG}/../../node_modules/.bin/prettier" --config "${PKG}/../../.prettierrc" --write "${WORK}/shrincs-wasm.ts" >/dev/null
if [[ "${CHECK}" == 1 ]]; then
  cmp "${WORK}/shrincs-wasm.ts" "${OUT_TS}" && echo "build-wasm: the committed module is reproduced byte for byte"
else
  cp "${WORK}/shrincs-wasm.ts" "${OUT_TS}"
  echo "build-wasm: wrote ${OUT_TS}"
fi
sha256sum "${WORK}/shrincs.wasm"
