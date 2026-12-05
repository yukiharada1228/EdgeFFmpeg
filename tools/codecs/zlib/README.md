# PNG deflate runtime module

The wrapper compiles only zlib 1.2.12 compression sources, without FFmpeg,
filesystem imports, threads or memory growth. It holds partial output between
rows and emits 4096-byte chunks, matching the intended PNG encoder call pattern.
The ABI input window is bounded to 1 MiB. The TypeScript adapter snapshots
larger rows and feeds segments with no intermediate flush, preserving a single
compressed stream. Each wide snapshot has its own resource lease. The linear
memory is fixed to 8 MiB. Native heap, callers,
frame buffers and Worker overhead require separate accounting before integration.

`inputs.json` pins the official archive, toolchain revision, local source files
and first Wasm artifact. Generated sources/binaries stay under `.build`, with a pinned test-only base64
fixture under tests/fixtures/png for clean-checkout lifecycle tests.
Check the archive SHA before extraction; no downloaded code is committed here.

Build from the repository root with the pinned emsdk installed:

```sh
python3 tools/codecs/zlib/build.py --source .build/codecs/zlib/zlib-1.2.12 --archive .build/codecs/zlib/zlib-1.2.12.tar.gz --emsdk .build/toolchains/emsdk --out .build/codecs/zlib/verified-build
cc -std=c99 -Dfdopen=fdopen tools/codecs/zlib/native-oracle.c .build/codecs/zlib/zlib-1.2.12/{adler32,crc32,deflate,trees,zutil}.c -I .build/codecs/zlib/zlib-1.2.12 -O3 -o .build/codecs/zlib/native-oracle
node tools/codecs/zlib/verify.mjs .build/codecs/zlib/verified-build/edge-zlib.wasm .build/codecs/zlib/native-oracle
```

The test-only native executable independently drives the same pinned compression
source with five rows per stream. All 66 combinations (eleven levels, six row
sizes around 4 KiB and up to 64 KiB) must match compressed bytes and independently
inflate to the original data. Host Node zlib compressed bytes initially differed;
its unpinned version/call pattern is unsuitable as the bitexact oracle. Node is
used only for independent decompression. Invalid creation bounds and calls after
finish are checked too. This does not verify PNG headers, filtering, interlace,
FFmpeg bitexact output, Workers execution or a safe public Wasm handle API.

The C ABI assumes trusted live context pointers and owned input/output views.
It is not exposed to application callers. The TypeScript adapter in packages/avcodec/src/png-deflate.ts owns pointer
validation, lifetime/resource accounting and cancellation. The PNG command
backend uses that adapter with a trusted build-pinned module.

The TypeScript adapter accepts a trusted build-pinned WebAssembly.Module. Workers
requires a runtime-provided compiled module; it must not compile arbitrary bytes
at request time. The adapter validates ABI/imports and reserves linear memory
plus its current owned output chunk. The caller budgets retained chunks, module
loading/compiler overhead and incoming rows. No dynamic compile fallback exists.

The Node CLI accepts `--png-zlib-wasm <path>` before `--`, verifies exact size
and SHA-256 against inputs.json with bounded reads, and then compiles the module.
See docs/contributing/png.md for a command example and the scoped encoder/CLI
verification. This explicit local loader does not download code or use the test
fixture as a runtime fallback.

For level zero, intermediate segments end at the cumulative 32 KiB window
boundary used by the pinned zlib deflate_stored implementation. Genuine row
ends are retained. Arbitrary 1 MiB cuts can make zlib emit an extra stored-block
header even without a flush. Native PNG byte comparisons include three-window
rows with different row-end offsets to guard that distinction.
