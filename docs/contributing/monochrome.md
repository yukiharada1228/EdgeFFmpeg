# monochrome video filter

`monochrome` converts video to gray with a custom chroma color filter: each luma sample is blended toward a chroma-distance response (`chromaFilter`/`envelope` in `vf_monochrome.c`), and the U/V planes are cleared to the mid value (128 for eight-bit). It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_monochrome.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-MONOCHROME`; the descriptor is `packages/avfilter/src/video-ops/monochrome.ts`.

## Syntax

`monochrome[=cb:cr:size:high]`, or the named options `cb`, `cr`, `size` and `high`, in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order: `cb`, `cr`, `size`, `high`.

| Option | Type | Range | Default |
|---|---|---|---|
| `cb` | `AV_OPT_TYPE_FLOAT` | -1..1 | 0 |
| `cr` | `AV_OPT_TYPE_FLOAT` | -1..1 | 0 |
| `size` | `AV_OPT_TYPE_FLOAT` | 0.1..10 | 1 |
| `high` | `AV_OPT_TYPE_FLOAT` | 0..1 | 0 |

The four options are `AV_OPT_TYPE_FLOAT`, parsed by the scoped adaptation in `filterFloatOption`: the value is an AVExpr expression evaluated as a double with the constants `default` (the option default), `max`, `min`, `none` (0) and `all` (-1, native's `~0`). The **double** result is range-checked against `[min, max]` — NaN slips through both comparisons exactly as in native — and only then narrowed to float32 (`Math.fround`), matching `av_opt`'s `write_number` path. Range failures report `Invalid monochrome <option>: value out of range`; expression failures report `Invalid monochrome <option>: <reason>`.

## Kernel

The per-pixel pipeline is a float32 port of `monochrome_slice8` (the only depth that runs here):

- `b = cb * 0.5f`, `r = cr * 0.5f` (float32), `invSize = 1.f / size`.
- Per pixel: `u = u_sample * (1/255) - 0.5f`, `v = v_sample * (1/255) - 0.5f` (chroma subsampled by `log2_chroma_w/h` of the format), `y = y_sample * (1/255)`.
- `chromaFilter`: `expf(-(clip(((b-u)^2 + (r-v)^2) * invSize, 0, 1)))` — every multiply/add rounded to float32, `Math.exp` standing in for `expf` (correctly rounded enough that all tested outputs are byte-identical).
- `envelope`: a piecewise smoothstep on luma — `1 - t^2` for `x < 0.6f` with `t = |x/0.6f - 1|`, else `t^2 * (3 - 2t)` with `t = (1-x)/0.4f`.
- Blend: `t = envelope(y) + (1 - envelope(y)) * high`, then `ny = (1-t)*y + t*filter*y` evaluated left-to-right as `((1-t)*y) + ((t*ny)*y)`, each op float32.
- Output: `av_clip_uint8(lrintf(ny * 255))` — round half to even, saturating.

After the luma pass, U and V planes are `memset` to 128 across their full (possibly subsampled) extents. Unmasked planes pass through: for `yuva420p` the alpha plane is copied unchanged.

## Formats

`formats()` is the native `pix_fmts` list in declared order (42 formats: planar YUV and `yuvj` YUV plus YUVA at every depth from 8 to 16 bits; no GBRP, no gray, no packed formats). Frames run here only in the eight-bit layouts with frame storage: `yuv420p`, `yuv422p`, `yuv444p` and `yuva420p` (plus the `yuvj420p`/`yuvj422p`/`yuvj444p` linear-chain siblings, which resolve to the same storage layouts).

Negotiation converts everything else to a stored format exactly as native does: rgb24/bgr24 and gbrp pick `yuv444p`, nv12/nv21 pick `yuv420p`, yuva420p stays `yuva420p`, yuvj sources keep their `yuvj` names on linear chains. Native picks that have no frame storage here — `yuva444p`/`yuva422p` (from argb/rgba/abgr/bgra sources) and `yuvj444p` (from gray) — are refused at plan time by name before any output opens.

## Refused forms

- `enable=`: `Monochrome timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC | AVFILTER_FLAG_SLICE_THREADS`.
- Runtime commands (`cb`, `cr`, `size`, `high`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `monochrome runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported monochrome option`.
- Frames in a format outside the executable set, malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work and on every row.

## Unsupported scope

- High-bit-depth formats (`yuv420p9le` and up), `yuv440p`, `yuv411p`, `yuv410p`, big-endian formats, non-`yuvj`-sourced `yuvj` picks and `yuva422p`/`yuva444p` picks have no frame storage here; negotiations that pick them are refused by name.
- `enable=` timelines and runtime commands.
- Native's slice threading: the port is single-threaded per frame (output is identical; only scheduling differs).

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Determinism

Every C `float` operation is rounded to float32 (`Math.fround`) at the same points as native; the only transcendental is `expf`, where `Math.exp` on the float32 input matched native byte-for-byte on every tested frame. No arithmetic profile involvement.

## Evidence

`tests/differential/video-monochrome.test.ts` runs `.build/reference/ffmpeg` at test time on macOS arm64 against the pinned reference (sha256 `1b86106f…ab92`). Its inputs combine ramps and 0/255 extremes with LCG noise:

| Test title | Path | Comparisons |
|---|---|---|
| `matches native monochrome float32 luma remapping and chroma clearing on every executable format` | linear (`compileVideoFilterChain`) | 4 formats x {7x5, 6x4, 4x2} x 8 descriptions (defaults, positional and named options, expressions, `all`, hex-integer `cb`): 96 two-frame rawvideo byte matches |
| `matches native monochrome CLI rawvideo and framecrc on the linear path, including implicit conversions` | linear CLI `-vf` | 8 sources (the four formats, plus rgb24, bgr24, gbrp and nv12 through conversion with `-cpuflags 0`) x 4 chains x {rawvideo, framecrc}: 64 |
| `matches native monochrome filter_complex branches on the graph path in rawvideo and framecrc` | graph CLI `-filter_complex` | 4 sources x 2 graphs x 2 muxers, with two outputs each: 16 cases, 32 files |
| `matches native monochrome on the stream path through replay execution and the multi-input CLI` | stream | 6 `createReplayVideoExecution` rawvideo cases and 2 multi-input CLI cases (rawvideo and framecrc): 8 |
| `matches native monochrome through the timed backend on the actor and timed paths in rawvideo and framecrc` | actor (`producer` scheduler), timed (`pull` scheduler) | 3 sources x 2 chains x 2 muxers x 2 schedulers: 24 |
| `fails like native for invalid monochrome options before opening any output on every path` | linear, graph, stream, actor, timed | 6 rejections: native exits non-zero with no output file, and EdgeFFmpeg exits non-zero without opening an output |
| `negotiates every accepted source as native does and refuses formats without frame storage before output on every path` | linear, graph, stream, actor, timed, CLI | `monochrome=0.5:0.2:2:0.3` from 17 sources; 12 picks are executable here and run byte-exact, while gray (`yuvj444p`) and the four packed-alpha sources (`yuva444p`) are refused by name on every path and the CLI variants: 93 checks |

`tests/unit/video-monochrome.test.ts` covers parsing, float32 narrowing, ranges and messages, an independent float32 restatement of the kernel on four layouts x four option sets including alpha pass-through and chroma clearing, padded strides, budgets, malformed storage, invalid settings, `AbortSignal`, runtime command refusal on the actors, and the declared-format list.

## Proposed test contracts

| Id | File | Test title | Scope |
|---|---|---|---|
| `filter.monochrome.linear` | `tests/differential/video-monochrome.test.ts` | `matches native monochrome float32 luma remapping and chroma clearing on every executable format` | the four eight-bit formats, option forms, expressions and constants |
| `filter.monochrome.cli` | `tests/differential/video-monochrome.test.ts` | `matches native monochrome CLI rawvideo and framecrc on the linear path, including implicit conversions` | `-vf` rawvideo and framecrc, including rgb24/bgr24/gbrp/nv12 conversions |
| `filter.monochrome.graph` | `tests/differential/video-monochrome.test.ts` | `matches native monochrome filter_complex branches on the graph path in rawvideo and framecrc` | `-filter_complex` with two outputs |
| `filter.monochrome.stream` | `tests/differential/video-monochrome.test.ts` | `matches native monochrome on the stream path through replay execution and the multi-input CLI` | replay streams and the multi-input CLI |
| `filter.monochrome.timed` | `tests/differential/video-monochrome.test.ts` | `matches native monochrome through the timed backend on the actor and timed paths in rawvideo and framecrc` | the timed backend's `producer` and `pull` schedulers |
| `filter.monochrome.reject` | `tests/differential/video-monochrome.test.ts` | `fails like native for invalid monochrome options before opening any output on every path` | option refusal parity, with no output opened |
| `filter.monochrome.negotiation` | `tests/differential/video-monochrome.test.ts` | `negotiates every accepted source as native does and refuses formats without frame storage before output on every path` | native picks from 17 sources on every path |
