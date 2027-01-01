# rotate video filter

`rotate` rotates each frame by an angle in radians around its centre, optionally resizing the output and filling the uncovered area. It is ported from pinned FFmpeg 9.0.2 `libavfilter/vf_rotate.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-ROTATE`. The descriptor lives in `packages/avfilter/src/video-ops/rotate.ts`; the fill reuses `drawColorBytes` and `fillRectangle` from `packages/avfilter/src/video-pad.ts`, and the colour parser is drawbox's `av_parse_color` wrapper.

## Syntax

`rotate[=angle:out_w:out_h:fillcolor:bilinear]`. Aliases share a field, so positional arguments fill `angle`, `out_w`, `out_h`, `fillcolor`, `bilinear` in that order.

| Option | Alias | Type | Notes |
|---|---|---|---|
| `angle` | `a` | expression | Default `0`. Evaluated per frame. |
| `out_w` | `ow` | expression | Default `iw`. Evaluated at configuration. |
| `out_h` | `oh` | expression | Default `ih`. Evaluated at configuration. |
| `fillcolor` | `c` | colour | Default `black`; `none` disables the fill. Parsed by `av_parse_color` at init (`Cannot find color '...'`, EINVAL). |
| `bilinear` | | BOOL | Default 1; 0 is nearest sampling. |

Expressions see `in_w`/`iw`, `in_h`/`ih`, `out_w`/`ow`, `out_h`/`oh`, `hsub`, `vsub` (as `1<<log2_chroma`), `n` and `t`, plus the `rotw(a)` and `roth(a)` functions. `rotw`/`roth` compute `float sinx = sin(a)`, `float cosx = cos(a)` and sum the four `FFMAX(0, ...)` products in double.

## Configuration (config_props)

Runs at plan time on every path, before any output opens:

1. The angle is parsed with the `rotw`/`roth` table. A parse failure is `Error occurred parsing angle expression '...'` (EINVAL).
2. `out_w` is evaluated once without checks (`n`, `t`, `ow`, `oh` are NaN), then `out_h`, then `out_w` again. Each result is converted as `(int)(res + 0.5)`.
3. For the checked evaluations, a parse failure or a NaN result is EINVAL. An infinite or non-positive result returns 0 from `config_props` early (Native's `return ret` with `ret == 0`): `config_links` gives the output the input size, `nb_planes` stays 0 and every frame is only filled (zeros with `fillcolor=none`). This is reproduced.
4. A size in `(0, 0.5)` converts to 0, which `config_links` replaces with the input width or height. Processing then runs normally.

## Frame processing (filter_frame)

- `n` is the input link's `frame_count_out` (0 for the first frame), `t` is `pts * av_q2d(time_base)` (NaN without a pts).
- `angle_int = res * FIXP * 16` is the reference build's `fcvtzs` with four fraction bits: the int32 conversion of `angle * 2^20`, saturating on arm64 (`padIntConversion` with the profile).
- `s = int_sin(angle_int)`; `c = int_sin(angle_int + INT_PI/2)`. `int_sin` uses int64 arithmetic with C truncating division. The reference object code forms the cosine argument in wrapping int but folds `a < 0` into `angle_int < -INT_PI/2` and reduces modulo `2*INT_PI` with an unsigned division. An argument that overflows `INT_MAX` (angles above about 2046.43 rad) is therefore reduced as its 64-bit two's complement. `rotateIntCos` reproduces this; it was found by comparing angles 2047/2048 against the reference and reading the `vf_rotate.o` disassembly.
- The fill is `ff_draw_color` of the colour over the whole frame: RGB bytes as given, BT.601 MPEG range for YUV, full range for gray, for the legacy `yuvj420p`/`yuvj444p` links and for frames whose `colorRange` metadata is full range.
- Each plane walks the 16.16 fixed-point positions exactly as `filter_slice`: `xi`, `yi`, `xprime`, `yprime` and the centre offsets in wrapping int, `x += c; y -= s` per pixel and `xprime += s; yprime += c` per row. Native's slice threads only change where the walk starts, so the result does not depend on threads; differential tests still pin Native with `-filter_threads 1`.
- The four `simple_rotate` cases are checked first per plane, with `fabs(angle - k*PI/2) < FLT_EPSILON` and the per-plane sizes: a row copy at 0, and index permutations at `PI/2` and `3*PI/2` (when `outw == inh && outh == inw`) and at `PI`.
- Otherwise a sample is written only when `x>>16` is in `[-1, inw]` and `y>>16` in `[-1, inh]`. Bilinear sampling is `interpolate_bilinear8` (clamped integer corners, `(1<<16) - frac` weights, the final `>> 32`); nearest clamps `x>>16`, `y>>16`.
- `fillcolor=none` leaves unwritten pixels as the pooled output buffer holds them. Native's pool allocates with `av_buffer_allocz`, so with a frame-invariant angle (the same region written every frame) they stay zero, which is reproduced as long as nothing after rotate writes into its output in place. If a later in-place filter (for example `negate`) modifies rotate's output, the buffer returns to Native's pool carrying those bytes and Native's unwritten region then varies from run to run; this port always writes zeros there, so that case has no single Native answer to match and is not claimed. With an angle that varies, recycled buffers carry earlier frames' bytes, so that combination is refused.

## Formats

`formats()` returns Native's `pix_fmts` in declared order (34 formats). Frames run in the members with frame storage here: `gbrp`, `argb`, `rgba`, `abgr`, `bgra`, `rgb24`, `bgr24`, `gray`, `yuv444p`, `yuvj444p`, `yuv420p`, `yuvj420p`, `yuva420p`. Odd sizes with subsampled chroma use `AV_CEIL_RSHIFT` plane sizes. `gbrap`, `yuva444p`, `yuv410p`, the padded RGB formats and every 9/10/12/16-bit member (`interpolate_bilinear16`) are refused at plan time. Negotiation matches Native for all 17 accepted sources with no refusals (`yuv422p` -> `yuv444p`, NV -> `yuv420p`, `yuvj422p` -> `yuvj444p`, other sources keep their format).

## Paths

All five paths are supported. The linear, graph and stream paths run the stateless `frame`; there the angle must be frame-invariant (no `n`, `t`, or `st`/`ld`/`random`/`randomi`/`gauss`/`while`/`taylor`/`root`, whose state persists across Native's evaluations), otherwise planning fails with `... implemented on the actor and timed paths only`. The actor and timed paths run one `instance` per stream, which compiles the angle once (so `st`/`ld` registers persist like the `AVExpr`) and counts frames for `n`.

## Refused forms

- `enable=` timelines (Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`) and the generic `threads`/`thread_type`/`extra_hw_frames` options.
- Runtime `angle`/`a` commands: `refusesCommands` makes the actors reject every command with `rotate runtime commands are not implemented`. Native's `process_command` re-parses the angle without the `rotw`/`roth` table.
- `time()` and `print()` in any expression; expressions beyond the evaluator's bounds and functions it does not implement.
- `fillcolor=none` with a frame-varying angle, and frame-varying angles on the scoped paths (see above).
- Frames that do not match the configured link, malformed planes or strides, budgets over `maxFrameBytes` and invalid time bases fail explicitly; `AbortSignal` is checked every 64 rows.

## Evidence

- `tests/unit/video-rotate.test.ts`: `int_sin` and the folded cosine against a plain binary64 restatement and values from a C build; option parsing and refusals; `config_props` sizes including the early return and the zero-size fallback; an independent per-pixel restatement of the kernel (positions computed directly from `(i, j)` instead of walking) on every executable format; full-range fills; planning on every path and command refusal.
- `tests/differential/video-rotate.test.ts`: byte-for-byte comparison with the pinned reference binary: 20 frame-invariant descriptions (PI/6, -PI/4, the quarter turns with `ow=ih:oh=iw`, `bilinear=0`, fill colours and `none`, rotw/roth sizes, the early return, the zero-size fallback, saturated and overflowing `angle_int`) on 11 formats and 3 sizes on the linear plan; CLI rawvideo and framecrc with implicit conversions and odd yuv420p sizes; filter_complex branches; replay execution and the multi-input CLI; time-varying angles (`t*0.5`, `n*PI/8`, `st`/`ld`) through the actors (raw bytes and Native's framemd5 per-frame MD5 lines) and the timed backend on both schedulers; invalid-option parity and refusals with no output opened; negotiation.
- `tests/differential/video-negotiation.test.ts` checks the transcribed `pix_fmts` list in the shared negotiation cases.

framemd5 is not a muxer in this project, so the CLI comparisons use rawvideo and framecrc, and framemd5 is compared as Native's per-frame MD5 lines against the actor output.
