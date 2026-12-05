# PNG filter reference

A separate auxiliary Native profile now enables the twenty-nine current video
operator names plus LUT, the Native dependency required by negate. It also
retains PNG decode/encode, rawvideo, framecrc/image2pipe, file transport and
png_pipe. Runtime filter listings are checked in addition to configure flags.
These are development oracles; no Native executable is used in the media
runtime and Native availability does not imply runtime filter conformance.

Build and verify the reviewed profile:

```sh
npm run reference:png:filter
node tools/png-reference/filter.mjs
```

The Darwin arm64 pin records the exact upstream commit, compiler, OS build,
SDK zlib stub hash, header/runtime zlib versions, configure flags and three
artifact digests. Two fresh build directories produced identical binaries and
full metadata. This proves that reproduction in the observed environment;
it does not pin the entire toolchain. The builder creates a fresh generated
directory because reconfiguring an existing FFmpeg build can change embedded
source-path spellings. `--record-existing` validates an existing configuration;
it never promotes a pin.

The independent profile leaves the canonical reference and all four earlier
PNG profiles unchanged. Bootstrap includes `png-filter-reference` only on
platforms with a reviewed pin. General CI and the normal Linux runner select
the same reviewed profiles and include their required artifacts. There is no
fallback to an unreviewed system binary.

## Direct copy-filter evidence

The new Node and actual workerd/R2 tests each compare 2,160 complete direct
Native commands in 180 groups. All twelve sBIT sequences and fifteen PNG wire
types run the actual Native `copy` filter, raw/PNG codecs, framecrc/image2pipe
muxers, and zero/two/all frame limits. Both paths use scalar CPU selection and
an explicit sixteen-worker metadata profile. The comparison does not replace
`copy` with `null`.

This supplements the historical source-bound identity comparisons in the
original [significant-precision matrix](png-sbit.md). The Darwin gap is now
covered by direct execution. The expanded Native profile now also has a reviewed Linux x86_64 pin. Its
360 direct-copy contracts run on both reviewed platforms, and the normal Linux
manifest includes the three filter-profile files. That adoption expanded it
from 130 to 133 files; color/CMS/checkpoint coverage expanded it to 141; CLI color options and a
bootstrap recovery control now bring it to 144. A
separate normal-path execution verifies the current source after adoption.

## Linux candidate

The separate `PNG filter Linux stable candidate` workflow uses the locked
Linux x86_64 container and unchanged upstream/zlib archive hashes. It verifies
archive bytes before extraction, builds static zlib and the new profile,
reproduces all three binaries and static zlib from a distinct source/workspace
path, and checks runtime libraries/dependencies and actual filter availability.

Candidate tests temporarily add the proposed Linux metadata to the new pin
file and restore the original bytes in a finally block. Receipts bind the
exact test manifest, raw report, source snapshots, reviewed pin restoration,
canonical artifact identity and relocation result. The workflow preserves the
existing five pin records as well. A candidate result is not automatic pin
promotion or normal-path/production certification. Linux adoption requires an
audit of the actual artifact and producing source.

Run [47461005524](https://github.com/yukiharada1228/EdgeFFmpeg/actions/runs/47461005524)
passed all 369 candidate assertions with no skips. The downloaded artifact
15910640662 was audited against its archive digest and all 2,851 files in the
producing Git tree at `9812120`. Source snapshots and reviewed pins were restored
exactly. ELF identities, static zlib, loaded libraries, canonical-reference
digests and reproduction from two distinct source/workspace paths matched.
The [review receipt](../../compat/png-filter-linux-reference-integration.json)
records these bindings and the adopted binary digests. This review covers the
filter oracle and that candidate execution; later color/CMS changes and normal
current-source verification require their own results.
