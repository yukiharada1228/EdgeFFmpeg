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
emcc "$codec_tools/wrapper.c" "$codec_source/adler32.c" "$codec_source/crc32.c" "$codec_source/deflate.c" "$codec_source/trees.c" "$codec_source/zutil.c" -I "$codec_source" -O3 -sSTANDALONE_WASM=1 -sALLOW_MEMORY_GROWTH=0 -sINITIAL_MEMORY=8388608 -sSTACK_SIZE=65536 -sMALLOC=emmalloc -sABORTING_MALLOC=0 -sFILESYSTEM=0 '-sEXPORTED_FUNCTIONS=["_edge_zlib_abi","_edge_zlib_create","_edge_zlib_input","_edge_zlib_output","_edge_zlib_produced","_edge_zlib_remaining","_edge_zlib_begin","_edge_zlib_step","_edge_zlib_destroy"]' --no-entry -Wl,--export-memory -Wl,-Map,"$codec_out/link.map" -o "$codec_out/edge-zlib.wasm"
