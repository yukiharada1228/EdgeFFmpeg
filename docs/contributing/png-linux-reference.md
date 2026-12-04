# Linux PNG reference integration

The locked-image discovery comparison in run `47360219787` passed 1,053 tests
with zero failures/skips. All 27 source-bound files ran and source/reference/pin
hashes were stable. Its artifact `15856215525` has SHA256
`d721f08a496431e5a6e1495f273a42a0fb4a79d6b1afb08304fcb194a87c95f1`.
This is evidence for that comparison scope, not full FFmpeg compatibility.

The discovery build embedded its workspace's absolute include/link paths. The
stable recipe in `tools/upstream-build/png-linux.mjs` instead uses paths relative
to each profile build directory. It still requires the locked Linux x86_64
container, pristine pinned FFmpeg and the complete source/archive verification
for static zlib 1.2.12. Darwin's existing SDK-zlib recipe and pin identities remain
unchanged. The stable Linux binaries require fresh validation before promotion.

`tools/png-reference/linux.mjs` provides the normal Linux verification path used
by the existing test helper. It checks exact metadata identity, recipe/configure
flags, upstream/archive identities, binary hashes and ELF architecture, static
zlib, loaded dependency names/hashes and actual version outputs. Host-kernel
version is recorded as informational because containers share that kernel; it is
the only metadata field excluded from equality. No runtime-library or toolchain
identity is relaxed. The recipe continues to state that full toolchain
reproducibility is not certified.

The dedicated `linux-probe/png-stable/**` workflow builds the three profiles,
rebuilds all nine binaries and static zlib at a second workspace/source path,
and requires byte-identical results. It then writes explicit proposal pins in
its temporary checkout and runs 28 original test files through the normal helper,
with no discovery replacement plugin. The receipt binds test/source/reference
hashes, proposal/original pins, relocation proof and raw Vitest output. Any failure,
skip, missing file or changed source/reference fails validation.

Those CI proposal files are saved as reviewable artifacts. The workflow never
commits or publishes reviewed pins. At this checkpoint Linux PNG pin promotion,
normal bootstrap/build-command integration and ordinary CI artifact preparation
remain pending the actual stable-build and normal-verifier results. Unsupported
platform declarations are not changed merely because a recipe was written.

Local preparation checks pass 64 selected PNG tests, all 3,125 unit tests
(11 platform cases not applicable), complete type checks, lint, package boundaries
and workflow syntax validation. These do not replace the pending actual Linux
relocation and normal-verifier comparison.

The candidate job reuses the already-produced canonical reference artifact from
run `47362885640` (its recorded ID/digest/source are in `canonical-artifact.json`)
and still requires exact reviewed canonical binary/library hashes. This avoids
rebuilding the unchanged canonical target for each PNG-only iteration. It has no
fallback if the artifact is absent. Ordinary CI build integration is a later step.
Python source verification disables bytecode-cache writes so building cannot
introduce untracked files into the source snapshot.
