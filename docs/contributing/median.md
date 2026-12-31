# median video filter

`median` replaces every sample with a percentile of the samples in a rectangular window around it. It is adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/vf_median.c`, `median_template.c` (the C path; `x86asm` is disabled in the Linux reference and there is no aarch64 assembly) and `median.h`. Provenance is in `packages/avfilter/NOTICE-MEDIAN`; the descriptor is in `packages/avfilter/src/video-ops/median.ts`.

## Syntax

`median[=radius:planes:radiusV:percentile]`, or the named options in any order; later values override earlier ones. Positional arguments fill the options in declaration order (four slots). `enable=` must be named.

| Option | Type | Notes |
|---|---|---|
| `radius` | `AV_OPT_TYPE_INT` | Horizontal radius, `[1,127]`, default `1`. |
| `planes` | `AV_OPT_TYPE_INT` | Bit mask of the planes to filter, `[0,15]`, default `15`. Cleared planes are copied. |
| `radiusV` | `AV_OPT_TYPE_INT` | Vertical radius, `[0,127]`, default `0`, which means "same as `radius`". |
| `percentile` | `AV_OPT_TYPE_FLOAT` | `[0,1]`, default `0.5`; the double is range-checked, then stored as float32 (`filterFloatOption`). |

The integer options are expression-evaluated and rounded as `av_opt_set` does (`filterIntegerOption`). The constants `default`, `min`, `max`, `none` and `all` are available.

## Parameters

`config_input` sets `radiusV = radiusV ? radiusV : radius`, then `check_params` walks the planes in order and, for every plane selected by `planes`, clips `radius` to `(planewidth - 1) / 2` when the plane is narrower than `2*radius + 1`, and `radiusV` to `(planeheight - 1) / 2` likewise. The clipping is persistent, so the smallest selected plane decides for all planes (on `yuv420p` the chroma planes clip both radii unless `planes` leaves them out), and a one-sample-wide plane gives radius 0. Plane sizes are `AV_CEIL_RSHIFT` of the frame size for chroma.

The threshold is `t = (int)((2*radius*radiusV + radiusV + radius) * 2.f * percentile)`: an int converted to float, multiplied by `2.f` (exact) and by the float32 percentile (one rounding), truncated. A single product cannot be contracted, so `t` is identical on every build and arithmetic profile. Since the window holds `W = (2*radius+1)*(2*radiusV+1)` samples, `t = trunc(float32((W-1) * percentile))`; the output is the smallest value whose cumulative count in the window exceeds `t` (`percentile=0` is the minimum, `1` the maximum).

The parameters are computed from each frame's own shape, which is what a native graph reconfigured for a new frame size computes.

## Kernel

`filter_plane_8` (`DEPTH 8`: `BINS = 16`, `SHIFT = 4`) keeps, per column, a coarse histogram (high nibble) and a fine histogram per coarse bin (low nibble), all `uint16_t`. Job 0 starts the column histograms with `radiusV + 1` copies of row 0 plus rows `0 .. radiusV-1`; each output row removes row `max(0, i - radiusV - 1)` and adds row `min(h - 1, i + radiusV)`, so the vertical window replicates the top and bottom rows. Each row then slides the horizontal window over the columns with replicated left/right edges: the coarse histogram is updated per column, the coarse bin holding the `t`-th sample is found, and that bin's fine histogram is either rebuilt (`luc[k] <= j - radius`) or advanced incrementally from its last column `luc[k]`, exactly as in the template, including the `hmuladd` that replicates the last column. The port keeps every bin and every `luc[]` cursor a `Uint16Array` element, so all wraparound is the C wraparound. `av_assert0` failures (impossible for valid `t`) throw.

Because `luc[]` is `uint16_t`, a selected plane with `width + radius > 65535` would wrap the cursor and never finish the rebuild loop in native; such planes are refused at plan time and per frame instead of guessed.

### Slices

`nb_threads = max(1, min(planeheight[1] / (radiusV + 1), filter_threads))`, and job `n > 0` starts its histograms from the `2*radiusV + 1` rows above `slice_h_start + radiusV`, unclamped. Since `nb_threads` bounds every slice height by `radiusV + 1` (luma slices are at least as tall as chroma ones), each later job's first row is at least `radiusV + 1` below the top and its window fits inside the plane, which is the same window job 0 reaches by sliding. The port therefore runs one job per plane; the differential tests compare Native at `-filter_complex_threads 1`, the default thread count and `-filter_threads 1/3/8/16` on tall frames where `radiusV` limits the slice count.

## Formats

`formats()` is the native `pix_fmts` list in declared order (57 formats; unlike `vf_neighbor.c`, `gbrp`, `gbrap`, `gray` and `gray9` follow the eight-bit YUV members and the list has no `yuv440p10`, `gbrap14` or `yuva420p12`). Frames run here in the eight-bit planar layouts with frame storage: `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `gbrp` (legacy `yuvj` sources on linear chains). Negotiation matches native on every accepted source: packed RGB negotiates `gbrp`, NV12/NV21 `yuv420p`, and packed RGB with alpha (`argb`, `rgba`, `abgr`, `bgra`) negotiates `gbrap`, which has no frame storage and is refused by name before any output on every path. The 9..16-bit members (`gray16le` and friends; a `gray16be` source negotiates `gray16le`) and the other eight-bit members without storage are refused the same way when negotiated.

## Timeline

Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`. `enable=` runs on the activation scheduler (`actor`) and the producer scheduler of the timed backend through `parseTimed` and `actorFrame`: the expression is compiled at parse time with the `t`, `n`, `w`, `h` constants (a malformed expression fails at init as native's `set_enable_expr` does), evaluated per frame by the shared timeline, and a disabled frame passes through unchanged. The scoped paths (linear, graph, stream) refuse `enable=` with `Median timeline expressions are only implemented on the activation (actor and producer) schedulers`, and the pull scheduler refuses inline dynamic expressions (`Inline dynamic filter expressions currently require activation execution`), both before any output.

## Refused forms

- Runtime commands (`radius`, `planes`, `radiusV`, `percentile`, `enable`; native `process_command` re-runs `check_params`): `refusesCommands` makes the activation actors reject them with `median runtime commands are not implemented`.
- Any other option (including the generic `threads`/`thread_type`): `Unsupported median option`. Out-of-range, NaN or unparsable values: `Invalid median radius|planes|radiusV|percentile: ...`. Native fails all of these too.
- Malformed planes or strides, budgets over `maxFrameBytes`, invalid settings and invalid time bases fail explicitly; the `AbortSignal` is checked per row.

## Unsupported scope

- The 9..16-bit `filter_plane_N` instances and the eight-bit members without frame storage (`gbrap`, `yuva444p`, `yuva422p`, `yuv440p`, `yuv411p`, `yuv410p`).
- Runtime commands; `enable=` on the scoped paths and the pull scheduler.
- `framemd5` output for video: the project's media backend writes `rawvideo`, `image2pipe` and `framecrc` for video, so the differential tests use `rawvideo` and `framecrc`.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function (`actorFrame` adds the timeline on the actor path).

## Evidence

- `tests/unit/video-median.test.ts`: option parsing (scoped and activation), the native list, `check_params` clipping and the float32 threshold, the histogram kernel against an independent sorted-window restatement on every executable format, six sizes and twelve option sets plus a percentile sweep, refusals (formats, budgets, storage, settings, the uint16 cursor range, cancellation), planning on every planner, actor command refusals and an actor `enable=` timeline.
- `tests/differential/video-median.test.ts`: byte-exact with the pinned reference on the linear and graph planners (6 formats x 7 sizes including 1x1, 2x3, 3x1, 1x5, 17x9, 64x33, 33x70 x 14 filters, Native at one and default threads), tall multi-slice frames at `-filter_threads 1/3/8/16`, the rawvideo/framecrc CLI on linear, graph, stream (multi-input), activation, producer and pull, `enable=` timelines on the activation and producer schedulers, replayed stream branches, BMP/QOI image pipes and PNG (pinned PNG decoder plus the main reference), refusals before any output on every path, and negotiation.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
- Run on macOS arm64 against the pinned reference only; no Linux, workerd/R2 or production Cloudflare evidence for this filter.
