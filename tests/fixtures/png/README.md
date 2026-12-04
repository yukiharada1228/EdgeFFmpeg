This test-only base64 Wasm fixture is the unmodified artifact pinned by
`tools/codecs/zlib/inputs.json`. It lets lifecycle tests run without an ignored
local build or a toolchain download. Reproduce it using that directory's recipe;
the unit test verifies its exact SHA-256 before instantiation. Production callers
must supply a trusted, build-pinned WebAssembly.Module using the runtime loader.
The adapter rejects imports and checks ABI/memory shape; those checks alone do
not establish provenance of an arbitrary module.

Contains zlib 1.2.12 and Emscripten runtime support. Required notices are preserved
in `tools/codecs/zlib/LICENSE.zlib` and `tools/codecs/zlib/COPYING.emscripten`.
This fixture is not an implicit production codec loader or runtime fallback.

`deflate-native.json` records 66 native compressed-stream lengths/hashes. Regenerate
with the optional fourth argument to tools/codecs/zlib/verify.mjs after building
the test-only native oracle from the pinned archive.
