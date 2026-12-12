# colorize video filter

`colorize` overlays a solid color on a video stream: it converts a hue/saturation/lightness color into YUV constants and blends the luma toward them while replacing chroma outright. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorize.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORIZE`; the descriptor is `packages/avfilter/src/video-ops/colorize.ts`.

## Syntax

`colorize[=hue:saturation:lightness:mix]`, or the named options in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order.

| Option | Type | Range | Default |
|---|---|---|---|
| `hue` | `AV_OPT_TYPE_FLOAT` | 0..360 | 0 |
| `saturation` | `AV_OPT_TYPE_FLOAT` | 0..1 | 0.5 |
| `lightness` | `AV_OPT_TYPE_FLOAT` | 0..1 | 0.5 |
| `mix` | `AV_OPT_TYPE_FLOAT` | 0..1 | 1 |

All four are `AV_OPT_TYPE_FLOAT` through `filterFloatOption`: an AVExpr expression evaluated as a double with `default`/`max`/`min`/`none`/`all` (where `default`/`max`/`min` are that option's own range bounds), the double range-checked against the option's range then stored float32.

## Kernel

Per frame, `hsl2rgb(hue, saturation, lightness)` converts the color with every C `float` operation rounded to float32: `h /= 360.f`, the `s == 0` achromatic shortcut, `q = l < 0.5f ? l * (1.f + s) : l + s - l * s`, `p = 2.f * l - q`, and `hue2rgb`'s triangular branches (`t < 1/6`, `t < 1/2`, `t < 2/3` with `t` wrapped into `[0,1]` by single `±1` corrections). `rgb2yuv` then evaluates the BT.601 coefficients in **double** (the C literals are doubles) and truncates toward zero into the integer Y/U/V constants for the frame depth — 8-bit here, so `* 255`.

Per pixel the luma plane runs `lerpf(yv, sample, mix)` = `yv + (sample - yv) * mix` with each operation float32; the float result truncates toward zero into `uint8_t` like the C cast (values provably stay inside `[0,255]`). Both chroma planes are constant-filled with the converted `u`/`v` over their whole subsampled extent — native writes them per pixel but the value never varies. The alpha plane of YUVA formats is untouched, matching native's two slice jobs (luma blend, chroma fill).

## Formats

`formats()` is the native `pix_fmts` list in declared order (42 formats: planar YUV `yuv410p`/`yuv411p`/`yuv420p`/`yuv422p`/`yuv440p`/`yuv444p`, the `yuvj` siblings, 9–16 bit planar variants, and the `yuva` family at matching depths; no GBRP, no gray, no packed formats). Frames run here only in the eight-bit layouts with frame storage: `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`.

Negotiation matches native on every accepted source with zero refusals, identical to `monochrome`: YUV/gray/nv12/nv21 sources convert to `yuv444p`/`yuv420p` as scored, `yuva420p` keeps alpha, packed RGBA sources pick `yuva444p` (refused — no frame storage), `gbrp` converts to `yuv444p`, and the `yuvj` sources keep their JPEG-range names on linear chains.

## Refused forms

- `enable=`: `Colorize timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and runtime commands (`AV_OPT_FLAG_RUNTIME_PARAM`, `ff_filter_process_command`).
- Runtime commands (`hue`, `saturation`, `lightness`, `mix`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `colorize runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported colorize option`.
- Frames in a format outside the executable set (`yuv410p`/`yuv411p`/`yuv440p` and all high-depth/yuva422p/yuva444p picks), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked per row.

## Unsupported scope

- 9–16 bit, `yuva422p`/`yuva444p` and every non-planar-YUV negotiated format has no frame storage here; the executable table covers the four eight-bit layouts only. Native's `colorizey_slice16`/`colorize_slice16` (uint16) paths are not ported.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Evidence

- `tests/unit/video-colorize.test.ts` — option parsing, an independent naive restatement of the HSL→RGB→YUV conversion and kernels on every executable layout, and refusal coverage.
- `tests/differential/video-colorize.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths plus negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in shared negotiation cases.
