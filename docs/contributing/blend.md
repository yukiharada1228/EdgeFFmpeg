# blend and tblend video filters

`blend` blends two synchronized videos (top and bottom) plane by plane; `tblend` blends every frame of one video with its predecessor. Both are adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_blend.c`, `blend_modes.c`, `vf_blend_init.h` and `framesync.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-BLEND`; the descriptors are in `packages/avfilter/src/video-ops/blend.ts`, the kernels in `packages/avfilter/src/video-blend.ts` and the tblend converter in `packages/avfilter/src/video-tblend.ts`.

## Syntax

`[top][bottom]blend[=options]` (`-filter_complex` only: two inputs) and `tblend[=options]`. The shorthand order is the option table without constants: `c0_mode:c1_mode:c2_mode:c3_mode:all_mode:c0_expr:...:all_expr:c0_opacity:...:all_opacity`; after the first named option no positional value is accepted.

| Option | Type | Notes |
|---|---|---|
| `c0_mode`..`c3_mode` | `AV_OPT_TYPE_INT`, unit `mode` | default `normal` (0), range 0..39 |
| `all_mode` | `AV_OPT_TYPE_INT`, unit `mode` | default -1; a value >= 0 replaces every component mode |
| `c0_opacity`..`c3_opacity` | `AV_OPT_TYPE_DOUBLE` | default 1, range 0..1 |
| `all_opacity` | `AV_OPT_TYPE_DOUBLE` | default 1; a value < 1 replaces every component opacity |
| `eof_action`, `shortest`, `repeatlast`, `ts_sync_mode` | framesync child options, blend only | `repeat`/`endall`/`pass`, booleans, `default` only |

Mode values are a constant of the `mode` unit (`addition`, `addition128`=`grainmerge`, `and`, `average`, `burn`, `darken`, `difference`, `difference128`=`grainextract`, `divide`, `dodge`, `exclusion`, `extremity`, `freeze`, `glow`, `hardlight`, `hardmix`, `heat`, `lighten`, `linearlight`, `multiply`, `multiply128`, `negation`, `normal`, `or`, `overlay`, `phoenix`, `pinlight`, `reflect`, `screen`, `softlight`, `subtract`, `vividlight`, `xor`, `softdifference`, `geometric`, `harmonic`, `bleach`, `stain`, `interpolate`, `hardoverlay`) or an expression over those constants and `default`/`max`/`min`/`none`/`all`, rounded with `llrint`. Values that do not parse or evaluate to NaN fail as Native's `Unable to parse "<option>" option value "<value>"` (EINVAL, 234); values outside the range as `Error applying option '<option>' to filter '<name>': Result too large` (ERANGE, 222); unknown options (including the framesync options on tblend) as `Option not found` (8).

`cN` indexes the plane of the negotiated format: `gbrp` planes are G, B, R, so `c0` applies to green.

## Kernels

`config_params` then `ff_blend_init` at depth 8, per component: opacity 0 with a mode other than `normal` copies top; `normal` copies top at opacity 1, bottom at opacity 0, and otherwise computes `top * opacity + bottom * (1.f - opacity)`. Every other mode computes `top + (EXPR - top) * opacity` with the float opacity, where `EXPR` is the integer mode expression of `blend_modes.c` (C truncating division; `multiply128` and `interpolate` evaluate in float first, `interpolate` and `geometric` round with `lrintf`).

The reference build (clang, arm64) contracts both multiply-adds into `fmadd` (one rounding; `normal` rounds the bottom product first) and converts the float result by truncation to the low byte. `bleach` is the only mode whose `EXPR` goes negative; its 16-pixel vector loop converts with `fcvtzu.4s`, which saturates negative values to 0, while its 4-pixel and scalar tails use `fcvtzs` and keep the low byte, so the result depends on the column: columns below `width & ~15` (when `width >= 16`) saturate. `interpolate` calls the host `cosf` on `(float)(A * M_PI / 255)`; the darwin libsystem_m result is not correctly rounded (A = 138 is one ulp off), so the 256 values are recorded in `blendHostCosf` and compared with the host libm by the differential test. Each plane is produced through a 65536-entry table of the truncated results indexed by `top << 8 | bottom`.

Slices split rows only and every row of a plane has the plane width, so the result does not depend on the thread count (the differential tests still pin one filtergraph thread).

## blend synchronization and clock

`ff_framesync_init_dualinput` then `ff_framesync_configure`, as for overlay: top sync 2, EXT_STOP before, EXT_INFINITY after; bottom sync 1, EXT_NULL before, EXT_INFINITY after; `repeatlast=0` or `eof_action=pass` gives the bottom EXT_NULL after and sync 0; `shortest=1` or `eof_action=endall` gives both EXT_STOP after. An event without a bottom frame passes top through; with one, the output is a fresh frame with top's properties.

Native's `config_output` gives the output the framesync time base (the `av_gcd_q` of the synchronized inputs) and top's frame rate, and frames keep top's duration. That is top's own clock whenever the bottom is not synchronized (`repeatlast=0`, `eof_action=pass`) or the bottom time base is an integer multiple of top's (equal rates, or top 50 fps over bottom 25 fps). The descriptor's join profile uses clock `first` with `refuseSyncTimeBase`: `checkJoinClock` (in `packages/avfilter/src/join-sync.ts`) refuses every other pair before output (top 25 fps over bottom 10 fps gives Native a 1/50 output time base), on every path, in `planTimedVideoGraph` and in the CLI clock planner. Supporting those pairs needs a join clock with the framesync time base and top's frame rate and raw durations; it is a follow-up.

## tblend

A `rate` operator (`chainOnly`, `refusesCommands`) under the default activate: the first frame becomes `prev_frame` with no output; each later frame is blended as top over `prev_frame` as bottom, the output carrying its pts and duration, and becomes `prev_frame`. The input status reaches the output unchanged with `guess_status_pts`. The output keeps the input clock.

## Formats

`formats()` is `vf_blend.c`'s `pix_fmts` in declared order. Negotiation matches Native for every executable source tested (rgb24/bgr24 negotiate gbrp, nv12/nv21 yuv420p); sources that negotiate `gbrap` (packed RGB with alpha) or `yuva444p` are refused before output, and 9-16 bit inputs have no storage here and are refused as inputs. The 9-16 bit and float kernels are a follow-up.

## Refused forms

- `c0_expr`..`c3_expr`, `all_expr`, `enable=`, `ts_sync_mode=nearest`, runtime commands, the generic `threads`/`thread_type`/`extra_hw_frames` options, quoting and escapes.
- blend inputs whose framesync time base is not top's (see above); inputs of different sizes fail like Native (`First input link top parameters ... do not match ...`, EINVAL).
- tblend on the media backend and in graphs with several inputs/outputs/split/join filters (`chainOnly`); blend on the linear path (`-vf blend`), which does not run joins.

## Paths

blend: `graph`, `stream`, `actor` and `timed` (role `join`). tblend: `actor` and `timed` (role `rate`), on the CLI through the timed backend.

## Evidence

- `tests/unit/video-blend.test.ts` — an independent restatement of every mode (integer expressions, exact software FMA, truncation and the bleach vector saturation) against the kernels on every storage format with padded strides and several opacities; the copy-kernel selection and bleach's column dependence; option parsing, overrides and Native statuses; the framesync profile table and the time base refusal; graph-path passthrough without a bottom frame; the tblend converter's outputs, timestamps, status and releases.
- `tests/differential/video-blend.test.ts` — byte-exact comparisons with the pinned reference binary: the host `cosf` table against the host libm; every mode over every top/bottom byte pair (256x256) at six opacities plus 19- and 7-column tails at two; nine format pairs with 24 option spellings on the graph path; 21 replay-stream timing rows with eof_action/shortest/repeatlast and output timestamps; testsrc, color and rawvideo inputs on the media CLI in framecrc, rawvideo and per-frame MD5 versus framemd5; blend graphs and tblend chains on the actor (`producer`) and timed (`pull`) schedulers in rawvideo and framecrc; negotiation for 18 sources; and refusals before any output with Native's statuses.
