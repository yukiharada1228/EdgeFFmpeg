# Linux auxiliary PNG discovery

The `PNG Linux auxiliary discovery` workflow runs only for pushes under
`linux-probe/png-aux/**` (or manual dispatch once merged to the default branch).
Ordinary CI remains unchanged; the generic Linux probe skips its preparation
job for this dedicated branch family.

The job uses the existing digest-locked Linux x86_64 container on a GitHub
ubuntu runner. It records runner architecture, source commit, container identity,
compiler, package versions, dependency hashes and the exact zlib archive/static
library. The auxiliary FFmpeg profiles use the same pinned upstream commit and
zlib 1.2.12 source already reviewed for the PNG Wasm encoder. Dynamic host zlib
linkage is refused. The clean extracted zlib source is verified by the existing
offline verifier and copied before CMake, which renames zconf.h even during an
out-of-source build.

Three builds cover PNG decoder, declared CLI and raw-input encoder comparisons.
They produce `linux-png-aux-discovery` artifacts with binaries, configuration,
metadata and dependency evidence. No pin is added automatically. A successful
build is discovery evidence, not a passing PNG comparison or a conformance
certification. Artifact identity, fixed-library provenance and actual Node and
workerd/R2 comparisons must be reviewed before Linux pins or platform contracts
are extended. Kernel text alone is not runtime-library identity; dependency
hashes remain part of the evidence.

The builder is offline once the reviewed archive is staged. It refuses execution
outside Linux x86_64 and the locked container identity. Its plan can be inspected
on another host without building:

```sh
node tools/upstream-build/png-linux.mjs --plan
```

The workflow checks that `.build/reference` is absent and that canonical and
auxiliary reviewed pin files retain their original hashes. Existing Darwin
oracles are never used as Linux evidence. Toolchain reproducibility, Linux PNG
comparison coverage and production runtime/resource conformance remain open.
