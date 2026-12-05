# BMP codec and declared BMP image2pipe scope

The media backend supports finite, explicitly declared BMP image2pipe input and
rawvideo, BMP or BMP packet-copy output. It runs TypeScript code without Native
FFmpeg or an external media service at runtime. This is partial compatibility.

## Public API and CLI

`@edge-ffmpeg/avcodec` exports `decodeBmp`, `encodeBmp`, `BmpOptions` and `BmpError`.
Packets become independently owned, tight, top-to-bottom frame planes. The
containers package exports `openBmpStream` with bounded `ReadHandle` reads,
short-read handling, rational clocks, cancellation and one packet per iteration.

The existing `FFmpeg` API with `createMediaBackend()` accepts this scoped path:

```text
-f image2pipe -c:v bmp -i /input/frames.bin -c:v rawvideo -f rawvideo /output/pixels.bin
-f image2pipe -c:v bmp -i /input/frames.bin -c:v bmp -f image2pipe /output/frames.bin
-f image2pipe -c:v bmp -i /input/frames.bin -c:v copy -f image2pipe /output/copy.bin
```

One input/output, selected map aliases, frame limits, overwrite handling and the
existing transactional output group are connected. Copy does not require decoder
success. Input declarations and unsupported options fail explicitly.

## Compared behavior

- BI_RGB 1/4/8/16/24/32-bit images; OS/2 core and Windows 40/56/64/108/124-byte
  headers; palettes, top-down/bottom-up rows and missing row-alignment fallback.
- Supported 16/32-bit bitfields, inferred unused BGRA alpha, RLE4/RLE8 runs,
  literals, padding, deltas, early end and named malformed partial frames.
- All twelve Native BMP encoder input formats, canonical headers, masks,
  systematic palettes, discarded palette alpha and zero row padding.
- Named packed32 encoder negotiation, including unused bytes and alpha.
- Scoped raw packet layouts, BMP-to-existing-raw-codec bridges and BMP framing.

Evidence includes436 original decoder cases,118 full encoder packets,156 raw
layout cases,24 raw codec bridges,120 public Node CLI and54 local R2 CLI cases,
six R2 fault/recovery modes,13 workerd codec roundtrips and three stream clocks.
Additional comparisons cover384 malformed RLE inputs,1536 controlled Native RLE
row-capacity profiles, eight decoder-failing copy inputs and ten packed32
negotiation cases. The profile corpus stores full-payload SHA256 results and the
Native oracle/library/compiler provenance. Input recipes and upstream sources
are hashed by the corpus guard.

`BmpOptions.rleLineAlignment` accepts8/16/32/64. Default16 matches the pinned
local aarch64 build. Malformed RLE parser state depends on Native row capacity;
this option is an explicit reference profile, not CPU autodetection. A Native
decoder with a controlled buffer allocator verifies all four profiles.

The public `createMediaBackend` accepts `bmpRleLineAlignment` with the same
four values. When omitted it follows `numericProfile`: 16 for `darwin-arm64`
and 64 for `linux-x64` (including the default selected by
`pixelArithmetic: 'x86_64'`). An explicit alignment overrides that default.
The CLI dispatch forwards the selected capacity to every decoded BMP packet.
`bmp-cli-rle-profile.test.ts` checks the public command path against all 1,536
cached Native profiles, as well as both reference defaults.
`bmp-rle-profile.test.ts` additionally checks 336 commands in local workerd
without Node compatibility, covering all four capacities, both defaults and
explicit overrides of the Linux reference default. These are controlled Native
allocator profiles from the verified local corpus; running the Linux profile
in workerd on macOS does not establish new linux-x64 Native provenance.

## Resource and compatibility limits

Packet/frame allocation bounds are explicit; row reads/writes and packet counts
are bounded, processing follows backpressure and cancellation is checked. CLI
payload limits reserve a fraction of the resident budget for simultaneous
buffers. This is not measured total-heap or CPU-budget certification.

General BMP error/log parity, unusual RLE/depth combinations, image2 file
patterns, configurable probing limits, parser resynchronization, changing frame
geometry, general filter/clock/map semantics, distributed execution and
production Cloudflare/resource verification remain unfinished. The named BMP
and image2pipe capability entries remain partial. Passing these cases does not
certify full BMP, image2pipe or FFmpeg compatibility.

See the pinned sources and notices in `packages/avcodec/NOTICE-BMP` and
`packages/containers/NOTICE-BMP-STREAM`. The development-only oracle is
`tools/differential-runner/bmp-rle/oracle.c`; regenerate its binary with
`node tools/differential-runner/build-oracle.mjs bmp-rle`.

Recheck the cached corpus against1536 fresh Native runs with
`node tools/differential-runner/bmp-rle/generate.mjs --check`. The explicit
`--write` mode updates cached results and oracle provenance after the same source,
recipe, target and library checks. Runtime packages never invoke this tool.

## Native reference per platform

Every BMP comparison runs against the pinned Native reference of the platform it
runs on, resolved by `pinnedReference()` from `compat/reference-pins.json` (see
[Linux reference](linux-reference.md)). `tests/helpers/bmp-corpus.ts` keeps the
corpus manifest, source, recipe and commit checks of
`compat/behavior-specs/bmp/provenance.json`. That file is the darwin-arm64 record:
its `reference` must name the darwin-arm64 pin on every platform, and on
darwin-arm64 it must also equal the local binaries.

The cached RLE profiles are per platform:

| Pin | Corpus | Written by |
| --- | --- | --- |
| `darwin-arm64` | `compat/behavior-specs/bmp/{rle-profiles,oracle-provenance}.json` | `generate.mjs --write` on macOS |
| `linux-x64` | `compat/behavior-specs/bmp/linux-x64/{rle-profiles,oracle-provenance,manifest,provenance}.json` | `generate.mjs` without arguments, in the `corpora` job of the Linux probe workflow |

`bmp-rle-profiles.test.ts` reads the corpus of the local pin through
`readBmpRleProfiles()` and fails when it is missing; it never falls back to the
darwin corpus. For a Linux corpus it also requires the provenance written by
`tools/differential-runner/platform-corpus.mjs`, the tracked generator and oracle
source, and an oracle record that names the linux-x64 pin and links exactly its
pinned libraries. The platform corpus records checkout-relative oracle paths.

The committed linux-x64 corpus comes from the `corpora` job of Linux probe run
45596404811, on an Intel Xeon 6975P-C as uid 1000 in the pinned image, with the
oracle linked against the six linux-x64 pinned libraries. Its `rle-profiles.json`
happens to equal the darwin-arm64 rows byte for byte: these explicit-alignment
profiles are integer-only. That is an observation on each platform's own
reference, and neither corpus stands in for the other.

Native's default row capacity is a property of the reference build: libavcodec
allocates `STRIDE_ALIGN` linesizes, 16 on darwin-arm64 and 64 on linux-x64
(`HAVE_SIMD_ALIGN_64`). `bmp-rle-malformed.test.ts` compares with Native's
default, so it passes `referenceRleLineAlignment()`, read from the verified
reference's `config.h`, to `decodeBmp`. The CLI and `createMediaBackend` do not
expose `rleLineAlignment` yet and always use16.

`tools/differential-runner/bmp-rle/platform-corpus.json` is the descriptor for
`tools/linux/generate-corpora.mjs`, which builds the `bmp-rle` oracle first. A
local container run (`npm run linux:corpora -- --draft --only bmp-rle`) writes a
draft under `.build/linux-green/drafts/` for comparison only. `--check` compares
the committed corpus of the local pin with fresh results on any platform.

Four additional Native spatial cases preserve palette storage through direct
frame flips and positioned actor crop, and preserve packed monob vertical rows.
Horizontal monob reflection/crop and paletted or bit-packed transpose require
format negotiation and are rejected at unsupported direct entry points. These
checks do not add general CLI negotiation for the new wire formats.


## Public color conversion (2026-12-04)

Declared BMP image2pipe commands now connect decoded frames to the shared pixel
converter. The tested BMP source families are bgr24, bgra, zero-alpha bgr0,
gray/pal8, rgb555le, rgb565le and rgb444le. Output requests cover bgr24, bgra,
rgb24, rgba, argb, abgr, gbrp, gray, yuv420p, yuva420p, yuv422p, yuv444p, nv12
and nv21. For BMP encoding, requests outside its supported formats negotiate
to the corresponding encoder format, as in Native; rawvideo keeps the requested
format. The backend forwards its pixel arithmetic profile and honors scalar
`-cpuflags 0` for conversion.

The converter reads pal8 indices directly from their palette, including alpha;
it does not allocate an expanded RGB image. Palette YUV values round to eight
bits before chroma filtering. Packed RGB555/565 input expands low bits for
interleaved RGB output; planar RGB and RGB444 paths instead shift the component
bits. Native comparisons verify these distinct paths, including every one of
the 65,536 packed input words.

Validation on the pinned darwin-arm64 reference and local workerd:

- 2,240 BMP CLI comparisons across five initial source families, four widths,
  two heights, fourteen requested targets, rawvideo/BMP and default/scalar.
- 420 direct pal8 comparisons, including small geometry, full index ramps and
  seeded random colors/alpha; all 420 workerd SHA256 values match Native.
- 1,176 packed RGB input comparisons across seven widths/two heights, plus
  84 complete-word-domain comparisons (three formats, fourteen targets and
  default/scalar). The same 84 full-domain cases match workerd SHA256 values.
- 2,352 packed RGB BMP CLI comparisons, plus 280 initial-family and 336 packed
  RGB zero/two-frame comparisons through the public R2 adapter.
- Output frame/state budget preflight, padded/subarray storage, independent
  output ownership, cancellation and write failure. R2 tests also reject both
  changed input and same-content generation replacement and remove staging.

Output palette quantization through linear command filters now has scoped
evidence in [BMP filters](bmp-filters.md). Input probing and time selection are
covered in [BMP timing](bmp-thread-seek.md). Default bicubic packed RGB16 output from declared RGB inputs now has scoped
[evidence](packed-rgb.md). General filter/clock/map semantics and complete
diagnostic parity remain open. These checks do not establish production Workers memory/CPU bounds or new
Linux Native provenance. The relevant capability entries remain partial.

[Scoped midstream decoder error recovery](bmp-decode-errors.md) now connects
`-xerror`, `-noxerror` and `-max_error_rate` for initially and midstream malformed
decoder packets, with
Native status, output publication and timing comparisons.

[Native parser resynchronization](bmp-parser.md) now preserves leading,
inter-frame and EOF bytes through bounded BMP command parsing, including copy,
decoder recovery and post-flush seek replay. The library's strict framing mode
remains the default.
