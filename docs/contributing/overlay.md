# overlay video filter

`overlay` blends a second video (the overlay input) onto the main input at a fixed position, synchronized by framesync. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_overlay.c` and `libavfilter/framesync.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-OVERLAY`; the descriptor is `packages/avfilter/src/video-ops/overlay.ts`, the kernels and position evaluation are in `packages/avfilter/src/video-overlay.ts`, and the per-input synchronization settings are in `packages/avfilter/src/join-sync.ts`.

## Syntax

`[main][overlay]overlay[=x:y:eof_action:eval:shortest:format:repeatlast:alpha]`, or the named options in any order (`-filter_complex` only: the filter has two inputs).

| Option | Type | Notes |
|---|---|---|
| `x`, `y` | `AV_OPT_TYPE_STRING` | Position expressions, default `0`. Variables `main_w`/`W`, `main_h`/`H`, `overlay_w`/`w`, `overlay_h`/`h`, `hsub`, `vsub` (of the overlay format), `x`, `y`, `n`, `t`. |
| `eof_action` | `AV_OPT_TYPE_INT` | `repeat` (0, default), `endall` (1), `pass` (2) |
| `eval` | `AV_OPT_TYPE_INT` | `init` (0) or `frame` (1, default) |
| `shortest` | `AV_OPT_TYPE_BOOL` | default `0` |
| `format` | `AV_OPT_TYPE_INT` | `yuv420` (default), `rgb`, `auto` run here; the other modes are refused |
| `repeatlast` | `AV_OPT_TYPE_BOOL` | default `1` |
| `alpha` | `AV_OPT_TYPE_INT` | `auto`/`unknown` (0, default) and `straight` (2) run here; `premultiplied` (1) is refused |
| `ts_sync_mode` | framesync child option | `default` only |

Syntax errors in `x`/`y` are Native's `Error when evaluating the expression '...' for x` (EINVAL, status 234); unknown options are `Option not found` (status 8); option values that do not parse (or evaluate to NaN) are Native's `Unable to parse ...` (EINVAL, 234), and integer option values outside their range (`eval=2`, `eof_action=-1`, `ts_sync_mode=2`, `format=9`, `alpha=9`, infinities) fail `write_number`'s range check as `Error applying option '...' to filter 'overlay': Result too large` (ERANGE, 222).

## Position

`config_input_overlay` sets the variables from the negotiated links (`hsub`/`vsub` are `1 << log2_chroma` of the overlay format; `x`, `y` and `t` NaN; `n` 0) and `eval_expr` evaluates `x`, then `y`, then `x` again with the first results. Each value is `normalize_xy`'d: NaN becomes `INT_MAX`, otherwise `(int)d & ~((1 << sub) - 1)` with the main format's chroma shift. The expressions are recompiled per configuration, so `st()`/`ld()` state starts empty as it does at init.

Only positions that are constant over the whole stream are implemented: every expression reading `t` or `n` (NaN and 0 at init, per-frame values with `eval=frame`) or calling `time()` is refused, and with `eval=frame` expressions reading `x` or `y` or calling stateful functions (`st`, `ld`, `random`, `randomi`, `while`, `root`, `taylor`, `print`) are refused because their per-frame values carry state. Everything else evaluates to the same position on every frame, so `eval=frame` and `eval=init` give the same result. Positions outside the int range, whose `(int)` conversion differs between arm64 and x86-64, are refused.

## Synchronization

`ff_framesync_init_dualinput` then `ff_framesync_configure`: main sync 2, EXT_STOP before, EXT_INFINITY after; overlay sync 1, EXT_NULL before, EXT_INFINITY after. `repeatlast=0` or `eof_action=pass` turns eof_action into `pass` and gives the overlay EXT_NULL after and sync 0 (so `eof_action=endall:repeatlast=0` is `pass`); `shortest=1` or `eof_action=endall` gives both inputs EXT_STOP after. The framesync time base is the `av_gcd_q` of the sync inputs' time bases. The output link takes the main input's time base and frame rate; each event's pts is `av_rescale_q(fs->pts, fs.time_base, main time base)`, and the output frame is the main frame with its duration and properties.

The three generalized consume/advance loops (`synchronizeFrames` on the stream path, `createTimedSynchronizationStep` in the activation actors, `synchronizeTimedFrames` behind the timed executor) read these settings from the descriptor's `joinSync`; without it they keep vf_stack's behaviour, so hstack/vstack run unchanged. Before the first overlay frame (EXT_NULL) and after its EOF with `pass`, the overlay is absent and the main frame passes unchanged. When main ends first, the last main frame repeats at each later overlay frame until the overlay ends (main EXT_INFINITY), as Native does.

## Formats

`formats()` is the main (and output) list of the mode and `inputFormats(step, 1)` the overlay pad's own list, as `query_formats` declares them: `yuv420` main `yuv420p yuvj420p yuva420p nv12 nv21`, overlay `yuva420p`; `rgb` main `argb rgba abgr bgra rgb24 bgr24`, overlay `argb rgba abgr bgra`; `auto` shares `alpha_pix_fmts` on every pad. Negotiation matches Native for every source pair tested; an overlay source without alpha is converted to the overlay format (alpha 255), and `auto` sources that negotiate `yuva444p`, `gbrap`, `yuva422p` or 10-bit formats are refused before output because those layouts have no frame storage here.

## Kernels

The C paths of the reference build (no x86 `blend_row`), one slice: `blend_slice_yuv_8_8bits` (three `blend_plane_8_8bits` calls with the main component plane/offset/step, so `nv12`/`nv21` work, averaging the overlay alpha of the chroma sample's luma neighbours exactly as the C branches do), `alpha_composite_8_8bits` for mains with alpha, and `blend_slice_packed_rgb` with the `ff_fill_rgba_map` offsets. `FAST_DIV255` and `UNPREMULTIPLY_ALPHA` are integer-exact. The overlay is straight (`alpha` not premultiplied); a main with alpha (`yuva420p`, `rgba`, `bgra`, `argb`, `abgr`) is straight too, so the blend unpremultiplies against the main alpha. Blending runs only when `x < main_w && x + overlay_w >= 0 && y < main_h && y + overlay_h >= 0`.

## Refused forms

- `alpha=premultiplied`, `format=yuv420p10|yuv422|yuv422p10|yuv444|yuv444p10|gbrp`, `enable=`, `ts_sync_mode=nearest`, the expressions above, and runtime `x`/`y` commands (`refusesCommands`). Overlay on hardware frames does not arise: there are no hardware frames here.
- A straight-alpha 4:2:0 main with an odd width or height whose overlay reaches its last chroma column or row with overlay samples to spare: `blend_plane` then averages main alpha from the alpha plane's padding, which is not reproducible (`reads main alpha padding; not implemented`). Refused at plan time from `geometry`.
- A single-input chain (`-vf overlay`) is refused by the linear path, which does not run joins.

## Native threading

Native runs the blend over several slice threads. With a straight-alpha subsampled main (`yuva420p`), a slice's chroma blend reads main alpha rows that another slice's `alpha_composite` may already have written, so Native's output depends on thread scheduling. This port is the single-slice result, which equals Native with one filtergraph thread; the differential tests pin `-filter_complex_threads 1`.

## Paths

`graph`, `stream`, `actor` and `timed` (role `join`; the linear path does not run joins).

## Evidence

- `tests/unit/video-overlay.test.ts` — option parsing and errors, the eof_action/shortest/repeatlast framesync table, both synchronization engines with the overlay profile, an independent coordinate-based restatement of the blend for every implemented main format and mode, position evaluation and refusals, and the registry entry.
- `tests/differential/video-overlay.test.ts` — byte-exact comparisons with the pinned reference binary: the graph path API over eleven main/overlay pairs and ten placements; the stream path API over five timing scenarios (different rates and lengths) and eight eof_action/shortest/repeatlast variants, with output timestamps; the media CLI with testsrc, color and geq-alpha sources and a rawvideo input in framecrc, rawvideo and framemd5 (per-frame MD5); the timed backend on the actor (`producer`) and timed (`pull`) schedulers; negotiation against Native's verbose log for 180 source pairs and modes; and refusals before any output on every path, including `randomi` with `eval=frame` (whose Native position changes per frame) and the ERANGE/EINVAL option statuses; `randomi` with `eval=init` runs byte-exact on the timed backend.
