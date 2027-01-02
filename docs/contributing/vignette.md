# vignette video filter

`vignette` applies or reverses a natural lens vignetting. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_vignette.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-VIGNETTE`; the descriptor is `packages/avfilter/src/video-ops/vignette.ts`.

## Syntax

`vignette[=angle:x0:y0:mode:eval:dither:aspect]`, or named options in any order (`a` is an alias of `angle`).

| Option | Type | Notes |
|---|---|---|
| `angle`/`a` | expression | Lens angle, default `PI/5`; clipped to `[0, PI/2]` through float after each evaluation (NaN clips to 0). |
| `x0`, `y0` | expression | Circle centre, default `w/2`, `h/2`. |
| `mode` | `AV_OPT_TYPE_INT` | `forward` (0, default) or `backward` (1, the reciprocal factor). |
| `eval` | `AV_OPT_TYPE_INT` | `init` (0, default: once in `config_props`) or `frame` (1: before every frame). |
| `dither` | `AV_OPT_TYPE_BOOL` | Default `1`: adds the LCG dither `d / 2^32`, `d = d*1664525 + 1013904223`, to every sample. |
| `aspect` | `AV_OPT_TYPE_RATIONAL` | `[0, DBL_MAX]`, default `1`. `N/D` and `N:D` through sscanf (stored unreduced), otherwise the expression value (`{d, 1}` when integral, `av_d2q(d, 1<<24)` else, retried with `INT_MAX`). |

Expression variables are `w`, `h`, `n` (the input link's frame count), `pts`, `r`, `t` and `tb`. `av_expr_parse` failures are Native's init error (`Unable to parse expression for 'angle'`, EINVAL). In `eval=init`, `n`, `t` and `pts` are NaN. A NaN result of any of the three expressions switches the instance to per-frame evaluation for good, as `update_context` does.

## Kernel

`config_props` sets `xscale`/`yscale` from the link's sample aspect ratio (1:1 when unset) divided by `aspect` (`av_div_q`, then `av_q2d` stored as float) and `dmax = hypot(w/2, h/2)`. The factor at `(x, y)` is `cos(angle * d)^4` for `d = hypot(xx, yy) / dmax <= 1`, with `xx = (int)((x - x0)*xscale)`, and 0 beyond. It is stored as float (or `1/factor` in backward mode, possibly infinite). Packed `rgb24`/`bgr24` multiply each byte by the pixel's factor in float32. Planar luma and gray do the same. Chroma computes `factor(x << hsub, y << vsub) * (sample - 127) + 127`. Every sample then adds the double dither and saturates with `av_clip_uint8`.

On the darwin-arm64 reference build (`vf_vignette.o`) the `(int)` truncations of the map run as `frintz` in double and are never narrowed (no int saturation). The angle clip is `fmaxnm`/`fminnm`, the chroma multiply-add is one float `fmadd`, and the final conversion is `fcvtzs` (saturating, NaN 0). `hypot` and `cos` are the libsystem_m ports, and the expressions use the darwin-arm64 expression profile with its libm ports. The linux-x64 profile (the timed backend's `numericProfile`, the x86_64 pixel arithmetic on the scoped paths) uses the unfused sum and `cvttsd2si` semantics. That profile has not been checked against a Linux reference.

## Formats

`formats()` is Native's `pix_fmts` (`yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p rgb24 bgr24 gray`). Frames run in the six members with frame storage. `yuv411p`, `yuv410p` and `yuv440p` are refused at plan time. Negotiation matches Native on every accepted source with no refusals: nv12, nv21 and yuva420p become yuv420p, the packed RGBA and gbrp sources become rgb24, and yuvj sources become yuv420p, yuv422p or rgb24.

## Paths and state

All five paths are flagged. The dither sequence continues from frame to frame, and per-frame evaluation reads `n`, `t` and `pts` and the expressions' registers. On the stateless linear, graph and stream paths, `dither=1` (the default) and expressions of `n`, `t`, `pts` or `tb`, or with `st`, `ld`, `random`, `randomi`, `gauss`, `while`, `taylor` or `root`, are therefore refused before output. Use `dither=0` with `w`/`h` expressions there. The actor and timed paths run one `VignetteState` per stream (`instance`), configured from the planned link (`timedGeometry`: shape, sample aspect ratio, expression profile). The scoped paths read the sample aspect ratio from the frame metadata.

## Refused forms

- Expressions that read `r`: the input frame rate is not given to frame operators here.
- `time()`/`print()`, libm calls without a libsystem_m port (`sinh`, `cosh`, `tanh`, `atan`, `asin`, `acos`), and expressions beyond the evaluator's bounds.
- `enable=`, generic options and runtime commands.
- Option errors keep Native's messages and statuses: `Result too large` for out-of-range `mode`, `eval` and `aspect`, `Invalid argument` for a malformed `dither`, and the init parse error above.

## Evidence

- `tests/unit/video-vignette.test.ts`: option and aspect parsing, an independent restatement of `config_props`, `update_context`, the dither and the pixel loops over several frames (per-frame expressions, backward infinities, sample aspect ratios), and refusals.
- `tests/differential/video-vignette.test.ts`: byte-exact comparisons with the pinned reference on the linear plan (raw and testsrc fixtures, 16 frame-invariant configurations), the media CLI, filter_complex graphs, replay streams, the activation actors with framemd5 (dither, per-frame `n`/`t`/`pts`/`tb`, the NaN switch, `random` and `st`/`ld` registers, non-square sample aspect ratios through `setsar`), and the timed backend on both schedulers. It also covers option failures and refusals before output, and negotiation.
- `tests/differential/video-negotiation.test.ts`: the transcribed list in the shared negotiation cases.
