# Linux PNG reference integration

The decoder, CLI and encoder auxiliary Linux PNG references are now explicitly
reviewed in the three `compat/png-*-reference-pins.json` records. The canonical
reference, which does not enable zlib, remains unchanged. These auxiliary
profiles are development oracles, with no Native runtime dependency in the
media library.

Run `47369727131`, job `145169043026`, passed 1,059 tests across 28 source-bound
files with zero failures/skips. Source, canonical/auxiliary references and
proposal pins remained stable. All nine binaries and static zlib reproduced
byte-for-byte at a second workspace and FFmpeg source path. The downloaded
artifact `15859901598` was audited against SHA256
`f64fa237c29abad5887f0e859bf12b570b9c67ff01b1373b297938e2b48c1c5f`.
`compat/png-reference-review.json` binds this evidence, test hashes, original and
promoted pins, binary identities and the 852 comparison contracts actually
observed passing. Contract identities are unchanged; only those platform lists
expand to Linux. Historical failures remain retained.

The stable recipe uses workspace-relative include/link flags, pristine pinned
FFmpeg and verified static zlib 1.2.12. The shared uncached Node verifier checks
exact metadata, recipe/configure flags, upstream/archive identities, binary
hashes and ELF architecture, static zlib, loaded dependency names/hashes and
actual version output. Host-kernel version is informational because containers
share their host kernel; it is the only excluded equality field. Darwin keeps
its original SDK-zlib, binary and OS-build checks. Full toolchain reproducibility
is not certified despite the successful two-path reproduction check.

`npm run reference:png`, `reference:png:cli` and `reference:png:encoder` select
the locked static recipe on Linux and retain the existing Darwin recipe. Linux
builds all three profiles together; `--record-existing` verifies the existing
profiles. `node tools/png-reference/verify.mjs [--kind decoder|cli|encoder]`
verifies without building. All Linux verification requires the locked container
identity and exact reviewed runtime-library bytes.

`npm run bootstrap` now includes `png-reference` after the canonical reference.
It fetches/reuses the hash-pinned zlib archive on Linux, preserves stale outputs,
builds only when verification fails and verifies again without a success cache.
`--offline --only png-reference` reuses verified local inputs;
`--zlib-archive <file>` supplies the archive explicitly. It never writes pins.
Python source verification disables bytecode-cache writes.

Ordinary CI prepares all reference/codec artifacts once, uploads the nine PNG
binaries/metadata and static zlib, then runs foundation, Workers and full-report
jobs in parallel. Every consuming job restores executable modes and uses the
locked image identity. A dedicated `linux-probe/png-verify/**` workflow checks
normal bootstrap, offline reuse and 39 PNG/QOI test files without proposal pins
or helper replacements. Its actual result is pending at this checkpoint.

Local macOS checks passed all 1,059 PNG cases and 3,126 unit tests (11 platform
cases not applicable), complete types/declarations/lint/boundaries, unchanged
Darwin oracle verification and bootstrap/offline verification. The Linux pin
review does not certify general PNG semantics, complete FFmpeg compatibility or
production Cloudflare behavior.

The dedicated candidate/normal jobs temporarily reuse the recorded canonical
artifact from run `47362885640`; metadata ID/digest/source are verified via
GitHub and its binary/library bytes must match the reviewed canonical pin.
There is no fallback if that artifact is absent. Ordinary CI builds its own
canonical reference and does not depend on this temporary artifact.

Normal run 47422261933 at source 8cbf216 passed all 6,889 assertions across 80
files with no skips. The artifact ZIP digest, all 2,764 producing Git source
entries, report/test-source bindings, clean before/after snapshots, nine ELF
binaries, static zlib and original three reviewed profile pins were audited.
Canonical binaries are not included in this artifact; their runner hashes match
the reviewed pin, and the canonical input artifact identity also matches GitHub.
This source predates wide low-color/monochrome/wide-output and changing-format
PNG additions. It resolves the earlier two QOI group timeouts for this scope.

The newer 105-file run 47436875579 failed while fetching zlib: the response did
not match the original archive hash and was rejected before PNG reference
builds or Native comparisons. No test results or new pins were established.
Strict bounded download retries and diagnostics are now implemented; follow-up
run 47440563123 is pending. See the successful and failed source-bound records
in `compat/qoi-linux-reference-integration.json`.

Normal four-profile run 47429323475 at f0b7ee3 passed all 8,448 assertions
across 89 files with no skips. Its archive digest, all 2,774 producing Git
source entries, report/test bindings, clean snapshots, twelve ELF binaries,
both static zlib libraries and four original reviewed pins were audited.
The adopted seek profile is included. This source predates wide low-color,
monochrome, wide-output, dynamic PNG and physical-aspect additions; those
changes gain no execution claim from this receipt. Earlier receipts remain
preserved. Follow-up run 47440563123 passed bootstrap and is comparing its
newer 105-file scope; its final result remains pending.
