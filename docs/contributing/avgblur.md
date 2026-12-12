# avgblur video filter

`avgblur` applies an average (box) blur to the selected planes. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_avgblur.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-AVGBLUR`; the descriptor is `packages/avfilter/src/video-ops/avgblur.ts`.

## Syntax

`avgblur[=sizeX:planes:sizeY]`, or the named options `sizeX`, `planes` and `sizeY`, in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order: `sizeX`, then `planes`, then `sizeY`.

| Option | Type | Range | Default |
|---|---|---|---|
| `sizeX` | `AV_OPT_TYPE_INT` (horizontal radius) | 1..1024 | 1 |
| `planes` | `AV_OPT_TYPE_INT` (plane bit mask) | 0..15 | 15 |
| `sizeY` | `AV_OPT_TYPE_INT` (vertical radius) | 0..1024 | 0 |

The values are parsed by the shared AV_OPT_TYPE_INT adaptation (`filterIntegerOption`). It accepts expressions, hexadecimal input, the `default`, `min`, `max`, `none` and `all` constants, and rounds half to even. A value outside its range fails with `Invalid avgblur <option>: ...`.

`sizeY=0` (the default) makes the vertical radius equal `sizeX`. Both radii are then clamped in `config_input` to half the chroma plane dimensions — plane 1 for planar formats, plane 0 for gray — using integer division, so a 5x3 `yuv420p` input (chroma 3x2) clamps `sizeX` to 1 and `sizeY` to 1. The clamp can reduce a radius to 0, which degenerates that axis to a copy.

A plane whose bit is not set in `planes` is copied unchanged. Bits without a plane (bit 3 for three-plane formats, bits 1 to 3 for gray) are ignored. For gbrp the bits follow the plane index, G=1, B=2, R=4.

## Kernel

Native `filter_slow8`/`filter_lut8` (and the 16-bit twins) compute the same value: `LUT_DIV(sum, area)` reads `lut[sum]`, which `build_lut` fills with `floor(sum/area)`, identical to `SLOW_DIV`'s integer division for every reachable sum. The adaptation therefore runs one path — the column-sum sliding window with edge replication — for every input. `area` is `(2*radiusV+1)*(2*radius+1)` and never changes at runtime, so no LUT is needed.

## Formats

`formats()` is the native `pix_fmts` list in declared order (57 formats: planar YUV, YUVA, GBR(A)P and gray at every depth, `yuvj` included), so the shared negotiators pick exactly what native picks. Frames run here in the six eight-bit layouts with frame storage, `yuv420p`, `yuv422p`, `yuv444p`, `gray`, `yuva420p` and `gbrp`, and in the legacy `yuvj420p`/`yuvj422p`/`yuvj444p` sources of linear chains. Other inputs get native's automatic conversion: nv12 and nv21 to yuv420p, rgb24 and bgr24 to gbrp.

Packed RGB with alpha (rgba, bgra, argb, abgr) converts to `gbrap` natively. `gbrap` has no frame storage here, so the negotiators refuse it at plan time with `Video filter avgblur input negotiates gbrap, which is not implemented`, on every path and before any output is opened.

## Refused forms

- `enable=`: `Avgblur timeline expressions are not implemented`. The native filter supports the generic timeline.
- Runtime commands (`sizeX`, `planes`, `sizeY`, `enable`): `refusesCommands` makes the activation actors fail any command that targets the operator with `avgblur runtime commands are not implemented`. Native accepts them through `process_command`.
- Any other option, such as `threads`: `Unsupported avgblur option`.
- Frames in a format other than the six above, malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work and on every row.

## Unsupported scope

- **Packed RGB with alpha.** rgba, bgra, argb and abgr negotiate `gbrap` natively and are refused before output (see Formats).
- High-bit-depth formats (9 to 16 bit), `yuv440p`, `yuv411p`, `yuv410p`, `yuvj440p`, `yuvj411p`, `yuva422p`, `yuva444p` and `gbrap` have no frame storage here; any negotiation that picks one is refused by name.
- `enable=` timelines and runtime commands.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Determinism

The blur is integer column sums and floor division — no rounding or arithmetic profile. Native's `filter` pointer picks `lut8`/`lut16` or `slow8`/`slow16` by `max*area >= 256^3`, but both pairs compute identical results, so the single path matches either. Native runs the filter single-threaded (`nb_jobs=0`), so the thread count cannot change output.

## Evidence

`tests/differential/video-avgblur.test.ts` runs `.build/reference/ffmpeg` at test time on macOS arm64 against the pinned reference (sha256 `1b86106f…ab92`). Its inputs combine ramps and 0/255 extremes with LCG noise:

| Test title | Path | Comparisons |
|---|---|---|
| `matches native linear avgblur options and plane masks across every declared format` | linear (`compileVideoFilterChain`) | 6 formats x {5x3, 6x4, 8x8} x 9 descriptions (defaults, positional and named options, plane masks, hex and arithmetic expressions, radius clamping at 200): 162 two-frame rawvideo byte matches |
| `matches native avgblur CLI rawvideo and framecrc on the linear path, including implicit conversions` | linear CLI `-vf` | 8 sources (the six formats, plus nv12 and rgb24 through conversion with `-cpuflags 0`) x 4 chains x {rawvideo, framecrc}: 64 |
| `matches native avgblur filter_complex branches on the graph path in rawvideo and framecrc` | graph CLI `-filter_complex` | 4 sources x 2 graphs x 2 muxers, with two outputs each: 16 cases, 32 files |
| `matches native avgblur on the stream path through replay execution and the multi-input CLI` | stream | 6 `createReplayVideoExecution` rawvideo cases and 2 multi-input CLI cases (rawvideo and framecrc): 8 |
| `matches native avgblur through the timed backend on the actor and timed paths in rawvideo and framecrc` | actor (`producer` scheduler), timed (`pull` scheduler) | 3 sources x 2 chains x 2 muxers x 2 schedulers: 24 |
| `fails like native for invalid avgblur options before opening any output on every path` | linear, graph, stream, actor, timed | 6 rejections: native exits non-zero with no output file, and EdgeFFmpeg exits non-zero without opening an output |
| `negotiates every accepted source as native does and refuses the packed-alpha gbrap picks before output on every path` | linear, graph, stream, actor, timed, CLI | `avgblur=3:7:2` from 17 sources (the 14 executable formats and yuvj420p/422p/444p), native's pick read from showinfo: 13 run byte-exact (`-cpuflags 0`, scalar) on the five paths (yuvj on linear chains); argb, rgba, abgr and bgra are refused naming `gbrap` on the five paths and through the media `-vf`/`-filter_complex` and timed producer/pull CLIs with no output opened. 89 checks |

`tests/unit/video-avgblur.test.ts` covers parsing, ranges and messages, a naive box-blur cross-check of the sliding-window kernel on all six layouts, unmasked plane copies, padded strides, budgets, malformed storage, invalid settings, `AbortSignal`, runtime command refusal on the actors, and the gbrap plan-time refusal.

## Proposed test contracts

| Id | File | Test title | Scope |
|---|---|---|---|
| `filter.avgblur.linear` | `tests/differential/video-avgblur.test.ts` | `matches native linear avgblur options and plane masks across every declared format` | the six eight-bit formats, option forms, plane masks, odd and even sizes |
| `filter.avgblur.cli` | `tests/differential/video-avgblur.test.ts` | `matches native avgblur CLI rawvideo and framecrc on the linear path, including implicit conversions` | `-vf` rawvideo and framecrc, including nv12 and rgb24 conversions |
| `filter.avgblur.graph` | `tests/differential/video-avgblur.test.ts` | `matches native avgblur filter_complex branches on the graph path in rawvideo and framecrc` | `-filter_complex` with two outputs |
| `filter.avgblur.stream` | `tests/differential/video-avgblur.test.ts` | `matches native avgblur on the stream path through replay execution and the multi-input CLI` | replay streams and the multi-input CLI |
| `filter.avgblur.timed` | `tests/differential/video-avgblur.test.ts` | `matches native avgblur through the timed backend on the actor and timed paths in rawvideo and framecrc` | the timed backend's `producer` and `pull` schedulers |
| `filter.avgblur.reject` | `tests/differential/video-avgblur.test.ts` | `fails like native for invalid avgblur options before opening any output on every path` | option refusal parity, with no output opened |
| `filter.avgblur.negotiation` | `tests/differential/video-avgblur.test.ts` | `negotiates every accepted source as native does and refuses the packed-alpha gbrap picks before output on every path` | native picks from 17 sources; gbrap refused by name on every path |
