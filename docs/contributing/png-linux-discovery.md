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

## Audited-artifact comparison

The separate `PNG Linux discovery comparison` workflow runs for
`linux-probe/png-compare/**`. Its `.github/png-linux-discovery.json` binds the
reviewed discovery run/artifact, metadata and executable hashes, runtime
libraries and the original bytes of all 26 existing PNG/auxiliary test files.
It first builds/verifies the ordinary canonical Linux reference, then restores
only the exact audited auxiliary profiles. Runtime library hashes are checked
on the comparison runner as well as the fixed zlib version.

An explicit discovery-only Vitest configuration redirects the test auxiliary
verifier to this manifest. Production verification and pin files remain
unchanged. Test assertions, matrices and child/test deadlines remain unchanged.
The comparison receipt rejects missing files, skips, failures, source/reference
changes or pin changes. A passing receipt still does not set a capability
certification or automatically add a reviewed Linux platform pin.

## First comparison and arithmetic correction

Run47353949324 passed382 tests and failed25: six YUV PNG byte comparisons
and19 grouped workerd timeouts. Source/reference/pins remained stable, and
all26 source-bound test files ran. This is failed evidence, not conformance.
The negotiation tests now choose the verified reference pixel arithmetic,
keeping the explicit aarch64 NV12/NV21 refusal controls. The same54 tests
passed on the reviewed macOS reference; Linux results remain pending.
No deadlines, matrix cases, byte assertions or runtime code changed.

## Current runtime and deadline-preserving groups

The next discovery comparison binds current runtime/test source to `0c0552a824c663d3f484fe1c253a149e37a4eeb9`.
It retains every prior command matrix, splitting three Workers files into
smaller groups with the same5000ms deadlines and unchanged byte/publication
assertions. On macOS633 groups pass, retaining3788 Native/workerd pairs and
13 fault controls. The command/request multiset preservation audit is described
in the feature branch docs/contributing/png-worker-groups.md.

The runtime adds final PNG/BMP input generation checks; the scope now includes
a27th file with70 generation/read/cancellation controls and14 stable Native
comparisons. Its helper/fixture and updated raw-PNG read unit are included.
All27 test source hashes are bound; references and reviewed pins are unchanged.
Linux results are pending. Previous failed artifacts remain failed evidence.
