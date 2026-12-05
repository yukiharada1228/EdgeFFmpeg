# Bounded zlib metadata reactor

This separate zlib 1.2.12 module provides inflation and compression primitives
for PNG ancillary metadata. The existing compression-only PNG row module and
its pins are unchanged. The metadata reactor has no imports, filesystem,
threads or memory growth. Its fixed memory is 8 MiB; owned input is at most
1 MiB per feed and output is at most 4 KiB per step. Callers must account for
that memory, retained buffers, lifetime, cancellation and final output bounds.
The private ABI requires trusted live context pointers.

`inputs.json` pins the original archive, Emscripten 7.0.0 checkout, build inputs
and new artifact. The builder verifies every source file against the archive
and uses a copied offline compiler cache. Generated build trees stay in `.build`.
A separate base64 fixture supports clean-checkout workerd tests.

```sh
python3 tools/codecs/zlib-metadata/build.py --source .build/codecs/zlib/zlib-1.2.12 --archive .build/codecs/zlib/zlib-1.2.12.tar.gz --emsdk .build/toolchains/emsdk --out .build/codecs/zlib-metadata/verified
```

The development oracle compiles `native-oracle.c` with the pinned zlib
compression sources. `verify.mjs MODULE ORACLE [REPORT]` checks 55 size/level
combinations, complete-stream round trips, byte equality to Native one-call
compression for non-stored levels, invalid bounds/calls, corrupt checksums,
dictionary-required status, partial input and repeated allocator reclamation.
Stored level 0 round trips are semantic checks: the runtime ICC adapter models
its distinct one-call stored-block layout separately. Workerd tests independently
exercise both primitives through a statically imported, hash-checked module.

This is an ICC implementation foundation. The API decoder/encoder uses it for
owned profiles and iCCP chunks, with a separate Native partial-stream policy and
stored-block adapter. This primitive verifier alone does not establish full
PNG/ICC pipeline parity. See the Native observations in
[PNG ICC investigation](../../../docs/contributing/png-icc.md).
