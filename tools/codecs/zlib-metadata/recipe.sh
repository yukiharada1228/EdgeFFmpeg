#!/usr/bin/env bash
set -euo pipefail
codec_source="$1"
codec_out="$2"
codec_tools="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$codec_out"
set +u
source "$3/emsdk_env.sh" >/dev/null 2>&1
set -u
export EM_CACHE="$codec_out/cache"
export EMCC_SKIP_SANITY_CHECK=1
emcc --version > "$codec_out/compiler.txt"
emcc "$codec_tools/wrapper.c" "$codec_source/adler32.c" "$codec_source/crc32.c" "$codec_source/deflate.c" "$codec_source/trees.c" "$codec_source/zutil.c" "$codec_source/inflate.c" "$codec_source/inftrees.c" "$codec_source/inffast.c" -I "$codec_source" -O3 -sSTANDALONE_WASM=1 -sALLOW_MEMORY_GROWTH=0 -sINITIAL_MEMORY=8388608 -sSTACK_SIZE=65536 -sMALLOC=emmalloc -sABORTING_MALLOC=0 -sFILESYSTEM=0 '-sEXPORTED_FUNCTIONS=["_edge_zmeta_abi","_edge_zmeta_create","_edge_zmeta_input","_edge_zmeta_output","_edge_zmeta_produced","_edge_zmeta_remaining","_edge_zmeta_begin","_edge_zmeta_step","_edge_zmeta_destroy"]' --no-entry -Wl,--export-memory -Wl,-Map,"$codec_out/link.map" -o "$codec_out/edge-zlib-metadata.wasm"
