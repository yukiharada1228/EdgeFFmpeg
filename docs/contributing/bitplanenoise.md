# bitplanenoise video filter

`bitplanenoise` measures bit-plane noise: for every pixel it counts how many of three edge-dependent neighbors share the pixel's masked bit, and either leaves the frame untouched while reporting the noisy-pixel fraction as frame metadata, or replaces every pixel with `factor * bit` (0 or the sample maximum). It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_bitplanenoise.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-BITPLANENOISE`; the descriptor is `packages/avfilter/src/video-ops/bitplanenoise.ts`.

## Syntax

`bitplanenoise[=bitplane:filter]`, or the named options `bitplane` and `filter`, in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order: `bitplane`, then `filter`.

| Option | Type | Range | Default |
|---|---|---|---|
| `bitplane` | `AV_OPT_TYPE_INT` | 1..16 | 1 |
| `filter` | `AV_OPT_TYPE_BOOL` | 0/1, `true`/`false`/`yes`/`no`/`on`/`off` and the other native boolean words | 0 |

`bitplane` is parsed by the shared AV_OPT_TYPE_INT adaptation (`filterIntegerOption`): expressions, hexadecimal input, `default`/`min`/`max`/`none`/`all` constants and half-to-even rounding. `filter` uses the shared AV_OPT_TYPE_BOOL adaptation (`filterBoolean`): `strtol`-style integers narrowed to int32 (only 0 and 1 survive) and the native boolean words. Anything else fails with `Invalid bitplanenoise <option>: ...`.

## Kernel

For each plane, `mask = 1 << (bitplane - 1)` and `factor = (1 << depth) - 1` (255 for the eight-bit formats that run here). Every pixel takes part in a three-neighbor vote (`CHECK_BIT`): the neighbors are the horizontal pair plus one vertical neighbor — down for all rows but the last, up for the last row — with the edge columns dropping the missing horizontal neighbor and the corner pixels keeping three checks total. A pixel is "noisy" when at least two of its three masked comparisons match, i.e. the vote count is `> 1`.

Two degenerate cases follow native's pointer arithmetic exactly:

- A plane of height 1 collapses the vertical stride to 0, so every "vertical" neighbor is the same row — including the pixel itself, which then always matches. This is reproduced with `neighborStride = 0` and was verified byte-exact against native on `4x1` inputs.
- A plane of width 1 makes native's trailing `CHECK_BIT` read past the row — undefined behavior. This port applies the single left-edge vote per pixel instead; width-1 planes are outside the parity envelope.

With `filter=0` (default) the input frame passes through with its planes reused; with `filter=1` a new frame holds `factor * bit` per pixel (0 or 255).

## Metadata

Every frame gains one `lavfi.bitplanenoise.<plane>.<bitplane>` entry per plane, whatever `filter` is set to. The value is native's `snprintf("%f", 1. - 2.*fabs(stats/area - 0.5))`: the noisy-pixel fraction mapped so 0.5 is 0 and 0 or 1 is 1, printed with six decimals. `stats` is a C `float`, so the count/area division is rounded to float32 (`Math.fround`) before the double-precision expression — matching native bit for bit.

## Formats

`formats()` is the native `pix_fmts` list in declared order (39 formats: planar YUV and `yuvj` YUV, GBRP and gray at every depth from 8 to 16 bits; no YUVA, no packed formats). Frames run here only in the eight-bit layouts with frame storage: `yuv420p`, `yuv422p`, `yuv444p`, `gray` and `gbrp` (plus the `yuvj420p`/`yuvj422p`/`yuvj444p` linear-chain siblings).

Negotiation converts everything else to a stored format exactly as native does: rgb24/bgr24 and the packed alpha formats (argb, rgba, abgr, bgra) pick `gbrp`, nv12/nv21 and yuva420p pick `yuv420p`, yuvj sources keep their `yuvj` names on linear chains. High bit depth, `yuv440p`, `yuv411p`, `gbrap`-family and `be` picks are refused at plan time by name before any output opens.

## Refused forms

- `enable=`: `Bitplanenoise timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`.
- Runtime commands (`bitplane`, `filter`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `bitplanenoise runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported bitplanenoise option`.
- Frames in a format outside the executable set, malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work and on every row.

## Unsupported scope

- Packed RGB output (`gbrap` family), high-bit-depth formats, `yuv440p`, `yuv411p`, big-endian formats and `yuvj` picks from non-`yuvj` sources have no frame storage here; negotiations that pick them are refused by name.
- `enable=` timelines and runtime commands.
- One-pixel-wide planes follow the defined left-edge vote rather than native's undefined read (see Kernel).

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Determinism

The vote is integer bit tests and the metadata is a float32-rounded division plus a fixed six-decimal format — no arithmetic profile involvement. Native runs single-threaded for this filter, so the thread count cannot change output.

## Evidence

`tests/differential/video-bitplanenoise.test.ts` runs `.build/reference/ffmpeg` at test time on macOS arm64 against the pinned reference (sha256 `1b86106f…ab92`). Its inputs combine ramps and 0/255 extremes with LCG noise:

| Test title | Path | Comparisons |
|---|---|---|
| `matches native linear bitplanenoise votes and plane coverage across every declared format` | linear (`compileVideoFilterChain`) | 5 formats x {5x3, 6x4, 4x1} x 8 descriptions (defaults, positional and named options, `filter` on/off, bitplane 16): 120 two-frame rawvideo byte matches, including the height-1 collapse |
| `matches native bitplanenoise CLI rawvideo and framecrc on the linear path, including implicit conversions` | linear CLI `-vf` | 8 sources (the five formats, plus nv12, rgb24 and yuva420p through conversion with `-cpuflags 0`) x 4 chains x {rawvideo, framecrc}: 64 |
| `matches native bitplanenoise filter_complex branches on the graph path in rawvideo and framecrc` | graph CLI `-filter_complex` | 4 sources x 2 graphs x 2 muxers, with two outputs each: 16 cases, 32 files |
| `matches native bitplanenoise on the stream path through replay execution and the multi-input CLI` | stream | 6 `createReplayVideoExecution` rawvideo cases and 2 multi-input CLI cases (rawvideo and framecrc): 8 |
| `matches native bitplanenoise through the timed backend on the actor and timed paths in rawvideo and framecrc` | actor (`producer` scheduler), timed (`pull` scheduler) | 3 sources x 2 chains x 2 muxers x 2 schedulers: 24 |
| `fails like native for invalid bitplanenoise options before opening any output on every path` | linear, graph, stream, actor, timed | 6 rejections: native exits non-zero with no output file, and EdgeFFmpeg exits non-zero without opening an output |
| `negotiates every accepted source as native does and refuses formats without frame storage before output on every path` | linear, graph, stream, actor, timed, CLI | `bitplanenoise=3:1` from 17 sources; every native pick is executable here (no packed-alpha `gbrap` pick — the list has no alpha formats), so all run byte-exact (`-cpuflags 0`, scalar) on the five paths and the CLI variants |

`tests/unit/video-bitplanenoise.test.ts` covers parsing, ranges and messages, a naive three-neighbor restatement of `CHECK_BIT` on five layouts x seven bitplanes x `filter` on/off including the metadata formula, unfiltered plane reuse, padded strides, budgets, malformed storage, invalid settings, `AbortSignal`, runtime command refusal on the actors, and the declared-format list.

## Proposed test contracts

| Id | File | Test title | Scope |
|---|---|---|---|
| `filter.bitplanenoise.linear` | `tests/differential/video-bitplanenoise.test.ts` | `matches native linear bitplanenoise votes and plane coverage across every declared format` | the five eight-bit formats, option forms, heights including 1 |
| `filter.bitplanenoise.cli` | `tests/differential/video-bitplanenoise.test.ts` | `matches native bitplanenoise CLI rawvideo and framecrc on the linear path, including implicit conversions` | `-vf` rawvideo and framecrc, including nv12/rgb24/yuva420p conversions |
| `filter.bitplanenoise.graph` | `tests/differential/video-bitplanenoise.test.ts` | `matches native bitplanenoise filter_complex branches on the graph path in rawvideo and framecrc` | `-filter_complex` with two outputs |
| `filter.bitplanenoise.stream` | `tests/differential/video-bitplanenoise.test.ts` | `matches native bitplanenoise on the stream path through replay execution and the multi-input CLI` | replay streams and the multi-input CLI |
| `filter.bitplanenoise.timed` | `tests/differential/video-bitplanenoise.test.ts` | `matches native bitplanenoise through the timed backend on the actor and timed paths in rawvideo and framecrc` | the timed backend's `producer` and `pull` schedulers |
| `filter.bitplanenoise.reject` | `tests/differential/video-bitplanenoise.test.ts` | `fails like native for invalid bitplanenoise options before opening any output on every path` | option refusal parity, with no output opened |
| `filter.bitplanenoise.negotiation` | `tests/differential/video-bitplanenoise.test.ts` | `negotiates every accepted source as native does and refuses formats without frame storage before output on every path` | native picks from 17 sources on every path |
