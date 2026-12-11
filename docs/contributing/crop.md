# crop video filter

`crop` follows pinned `libavfilter/vf_crop.c` at 946fcce. It is a `frame` operator
on all five video paths (linear, graph, stream, actor, timed). The descriptor is
`packages/avfilter/src/video-ops/crop.ts`, the plane kernel is
`packages/avfilter/src/video-crop.ts` and the `config_input`/`filter_frame` state
shared by every path is `createCrop` in `packages/avfilter/src/activation/crop.ts`.
Provenance is in `packages/avfilter/NOTICE-CROP`.

Before this change crop ran on the actor path only, and `-vf crop=...` and
`-filter_complex` crop on the media backend failed with `Unsupported video filter`.
The flag change is the one documented edit of the registry test's `legacy` table
(`crop:['actor']` became every path); see
[video-filter-registry.md](video-filter-registry.md).

## Paths

| Path | Member | State |
|---|---|---|
| linear (`-vf`), graph (`-filter_complex` on the media backend), stream (multi-input replay) | `parse`, `formats`, `validate`, `geometry`, `frame` | none: each frame is configured and placed on its own (n is 0, t is unused) |
| actor (producer, activation, read-frames, queued, scheduled) | `parseTimed`, `timedGeometry`, `actorFrame` | the command-capable `createCrop` state of the node (unchanged) |
| timed (pull) | `parseTimed`, `timedGeometry`, `instance` | one `createCrop` state per opened stream with the link time base |

`createCrop` is the single port of the vf_crop math on every path: `config_input`
(w evaluated, h, then w again; `normalize_double` with the NaN and INT range
EINVAL; `w &= ~((1 << hsub) - 1)` and the same for h unless `exact`; keep_aspect's
`av_reduce` of the display aspect; the w/h bounds EINVAL; the centred default
position) and `filter_frame`'s position update (`n` is the frames taken so far,
`t` is `pts * av_q2d(time_base)` as a double multiply, x then y then x again,
`normalize_double`, the clip to `[0, iw - ow]` and `[0, ih - oh]` and the chroma
alignment unless `exact`). The plane offsets of `filter_frame`
(`y * linesize + x * max_step` on planes 0 and 3, `(y >> vsub) * linesize +
((x * max_step) >> hsub)` on planes 1 and 2, the pal8 palette unchanged) are
`cropPlaneOffsets` in the kernel, used by the actor views and by the copies.

The actor path keeps its `actorFrame` and geometry commands unchanged: the actors
now prefer `actorFrame` over `instance` when a descriptor has both, so crop's
`instance` runs on the timed executor only. Registry validation allows `instance`
next to scoped paths when the descriptor also has `frame`.

## Options

`crop[=out_w[:out_h[:x[:y[:keep_aspect[:exact]]]]]]` or the keys `out_w`/`w`,
`out_h`/`h`, `x`, `y`, `keep_aspect` and `exact`; later values win. Defaults:
`iw`, `ih`, `(iw-ow)/2`, `(ih-oh)/2`, 0, 0. Variables: `in_w`/`iw`,
`in_h`/`ih`, `out_w`/`ow`, `out_h`/`oh`, `a`, `sar`, `dar`, `hsub`, `vsub`,
`x`, `y`, `n` and `t`. `pos` is not a vf_crop variable in 9.0.2: an expression
naming it fails `av_expr_parse` in `config_input` with EINVAL, as below.

Native errors on the scoped paths (status, message; the media backend reports the
message as its own failure, every one before any output opens):

| Input | Status | Message |
|---|---|---|
| unknown key (`foo=1`, also after `enable=`) | 8 | `Error applying option 'foo' to filter 'crop': Option not found` |
| a positional value past `exact` or after a key | 234 | `No option name near '<rest>'` |
| `keep_aspect=2`, `exact=foo` | 234 | `Error applying option 'keep_aspect' to filter 'crop': Invalid argument` |
| `enable=` (crop has no timeline support) | 176 | `Timeline ('enable' option) not supported with filter 'crop'` |
| `w=nan`, `h=0/0`, `w=t`, `w=pos`, `w=oh:h=ow` | 234 | `Error when evaluating the expression '<expr>'` |
| `w=1/0` | 234 | `Too big value or invalid expression for out_w/ow or out_h/oh. Maybe the expression for out_w:'1/0' or for out_h:'ih' is self-referencing.` |
| `w>iw`, `h<=0`, `crop=1:1` on yuv420p (truncated to 0x0) | 234 | `Invalid too big or non positive size for width '<w>' or height '<h>'` |
| `x=pos+1`, `y=1+pos` | 234 | `Undefined constant or missing '(' in '<rest>'` |
| `x=foo(1)` | 234 | `Unknown function in '<rest>'` |

Odd sizes on subsampled formats are truncated as Native does (`crop=3:3` on
yuv420p is 2x2, on yuv422p 2x3) unless `exact=1`. On the actor and timed paths the
existing `parseTimed` messages are kept; those paths fail the same rows before
any output opens.

## Formats

`formats()` is Native `query_formats`: `ff_formats_pixdesc_filter(0,
AV_PIX_FMT_FLAG_BITSTREAM | FF_PIX_FMT_FLAG_SW_FLAT_SUB)` over the negotiation
table in AVPixelFormat order (`cropFormats`), so monob/monow and the packed
subsampled formats (yuyv422, uyvy422, ...) are converted before crop as in Native.
Frames run in yuv420p, yuv422p, yuv444p, yuva420p, gray, nv12, nv21, rgb24, bgr24,
argb, rgba, abgr, bgra, gbrp and pal8 (pal8 has frame storage on linear chains
only; frame graphs refuse its negotiation). `validate` refuses every other
negotiated format by name (`crop pixel format rgb0 is not implemented`); formats
without frame storage here (yuv410p, yuv411p, high bit depth, yuvj on frame graphs)
are refused by the shared negotiation or input layer before output.

## Refusals (before any output opens)

On the linear, graph and stream paths, after Native's own option and
configuration errors (so `crop=16:4:x=n` still fails with Native's size EINVAL):

- x/y expressions of `n` or `t` (per-frame state).
- x/y expressions with `st`, `ld`, `random`, `randomi`, `gauss` or `time` (the
  AVExpr registers and the clock persist across Native's per-frame evaluations).
- x/y feedback across frames: x of x, y of y, or x of y together with y of x
  (`var_values[VAR_X]` and `[VAR_Y]` carry the previous frame's values).
- `sar`/`dar` expressions on a non-square sample aspect ratio, and `keep_aspect`
  that changes a known aspect ratio (the scoped paths carry no output aspect;
  rawvideo inputs have none, so keep_aspect is a no-op there as in Native).
- Odd x with `exact=1` on nv12/nv21 when the interleaved chroma row would reach
  past the visible row: Native reads the last byte from the line padding, whose
  content it does not define. On the timed path the same rectangle is refused
  when the frame reaches it.
- The generic `threads`, `thread_type` and `extra_hw_frames` options, and
  expressions the shared evaluator cannot compile.

Runtime `w`/`h`/`x`/`y` commands stay actor-only (`geometryCommands`); the timed
executor and the media backend have no command API, so commands addressed to crop
there are refused as for every other operator.

## Memory

`cropVideoFrame` allocates one output frame of the crop size and copies row by
row; the output and the input plane storage are bounded by `maxFrameBytes`,
strides and plane lengths are validated, the `AbortSignal` is checked on every
row and the input is never mutated. The timed instance holds one `createCrop`
state (17 doubles and the compiled x/y expressions); the scoped paths hold none.

## Evidence

`tests/differential/video-crop.test.ts` (pinned Native at test time):

- `matches native crop through the linear, frame graph and replay APIs across formats, options, sizes and patterns`:
  15 formats x 4 sizes x 17 option sets, gradient and noise, 1 and 3 frames: 939
  byte-exact, 75 Native EINVAL rows with Native's message on all three APIs, 6
  padding refusals.
- `matches native crop rawvideo and framecrc bytes on every CLI path and scheduler`:
  8 option sets, rawvideo and framecrc, linear, graph, stream, producer, activation
  and pull (1360 byte-exact; pal8 on the five non-linear paths refused).
- `matches native crop with scale, format and hflip on either side on every CLI path` (288).
- `matches native crop branches after split joined by hstack on the graph, replay, actor and timed paths` (60).
- `matches native framecrc for per-frame n and t positions, eval registers, x/y feedback and keep_aspect on the timed pull scheduler and the actor schedulers` (68).
- `fails like native for configuration and option errors before opening outputs on the scoped paths, and opens nothing on the timed paths` (132).
- `refuses per-frame state, generic options, padding reads and formats without crop storage before opening outputs` (53).
- `matches native crop on H.264 MP4 input through the linear path in rawvideo and framecrc` (18).

`tests/unit/video-crop.test.ts`: `parses Native shorthand and named options with later values winning, and keeps the defaults`,
`raises Native option errors with their statuses and refuses what the scoped paths cannot reproduce`,
`names the first undefined constant or unknown function as eval.c parse_primary does`,
`reports config_input failures with Native messages from geometry and repeats them per frame`,
`copies the vf_crop rectangles into owned tight planes for every executable format without touching the input`,
`bounds crop frames by maxFrameBytes, rejects malformed planes and strides and observes the abort signal per row`,
`runs one timed instance per stream with n counting its frames and t in the link time base`,
`flags crop on every path, keeps actorFrame for actors and allows instance beside frame only`.

`tests/integration/crop-r2.test.ts` (workerd, R2 input, R2 spool stores, R2
output): `publishes Native crop output on workerd with R2 input, spool stores and output` (72 runs on media, activation, producer and pull),
`rolls back a failed R2 publication and keeps the previously published object`,
`refuses unproven crop combinations and Native option errors without touching the published R2 object`.

The existing actor evidence still passes unchanged:
`tests/differential/timed-video-backend.test.ts` (1134 crop and scale rows) and
`tests/unit/video-operator-registry.test.ts` (crop's examples give identical
output on all five paths).

Known differences outside this change: the activation scheduler writes the link
aspect (15/8) in framecrc where Native's encoder takes the frame's (2/1) after a
keep_aspect crop, so the keep_aspect rows run on the producer scheduler; the actor
views of an nv12/nv21 padding-reading rectangle read the next row instead of
Native's line padding.
