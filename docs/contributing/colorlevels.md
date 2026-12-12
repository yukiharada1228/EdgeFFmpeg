# colorlevels video filter

`colorlevels` adjusts the input and output levels of the red, green, blue and alpha channels — the classic black/white point and gamma-range correction — with an optional preserve-color mode. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorlevels.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and `preserve_color.h`. Provenance is in `packages/avfilter/NOTICE-COLORLEVELS`; the descriptor is `packages/avfilter/src/video-ops/colorlevels.ts`.

## Syntax

`colorlevels[=rimin:gimin:bimin:aimin:rimax:gimax:bimax:aimax:romin:gomin:bomin:aomin:romax:gomax:bomax:aomax:preserve]`, or the named options in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order — the sixteen `AV_OPT_TYPE_DOUBLE` bounds, then `preserve`.

| Option | Type | Range | Default |
|---|---|---|---|
| `rimin` `gimin` `bimin` `aimin` | `AV_OPT_TYPE_DOUBLE` | -1..1 | 0 |
| `rimax` `gimax` `bimax` `aimax` | `AV_OPT_TYPE_DOUBLE` | -1..1 | 1 |
| `romin` `gomin` `bomin` `aomin` | `AV_OPT_TYPE_DOUBLE` | 0..1 | 0 |
| `romax` `gomax` `bomax` `aomax` | `AV_OPT_TYPE_DOUBLE` | 0..1 | 1 |
| `preserve` | `AV_OPT_TYPE_INT` (`unit=preserve`) | 0..6 | 0 |

All sixteen bounds are `AV_OPT_TYPE_DOUBLE` through `filterDoubleOption`: an AVExpr expression evaluated as a double with `default`/`max`/`min`/`none`/`all` (where `default`/`max`/`min` are that option's own range bounds), the double range-checked, stored unrounded. `preserve` reuses `preserveColorOption` from `colorchannelmixer`: exact CONST names `none`/`lum`/`max`/`avg`/`sum`/`nrm`/`pwr` resolve first (`preserve=max` is `P_MAX=2`, not the range maximum), other values are expressions whose constants keep the unit consts ahead of `default`/`max`/`min`/`none`/`all`; the result range-checks 0..6 then rounds half to even.

## Kernel

Per frame, `filter_frame` builds the level tables: `imin = lrint(in_min * 255)`, `imax = lrint(in_max * 255)`, `omin = lrint(out_min * 255)`, `omax = lrint(out_max * 255)` (`lrint` rounds half to even on the double product). A **negative** `imin` or `imax` triggers the auto min/max scan over the frame: packed formats scan each component's byte offset per pixel; `gbrp` scans plane 0 at the `rgba_map` plane-index byte offset (see divergences). `coeff = (omax - omin) / (imax - imin)` is stored float32.

Per pixel each channel computes `(v - imin) * coeff + omin` in float32 — the multiply and add each round to float32 — truncates toward zero like the C float-to-int conversion (x86 `cvttss2si` semantics: NaN, infinities and out-of-int32-range produce `INT_MIN`, which `av_clip_uint8` maps to 0), then clips to 0..255. Alpha uses its own `aimin`/`aimax`/`aomin`/`aomax` range and is never preserved.

With `preserve > 0`, the three truncated (unclipped) RGB outputs go through `preserve_color` (`lum` = max+min, `max`, `avg` = (sum+1)/3, `sum`, `nrm` = sqrt of normalized squares, `pwr` = cbrt of cubes, all float32 with max=255 normalization where applicable) producing `icolor`/`ocolor`; when `ocolor > 0` each output is rescaled by `ratio = icolor / ocolor` (float32 multiply, truncate) before the final clip. `preserve_color` is shared with `colorchannelmixer`.

Packed formats read/write components at their `ff_fill_rgba_map` byte offsets; `gbrp` maps R→plane 2, G→plane 0, B→plane 1 and the preserve path works per pixel across the three planes, like native's planar `DO_COMMON` variant.

## Formats

`formats()` is the native `pix_fmts` list in declared order (26 formats: padded `0rgb`/`0bgr`/`rgb0`/`bgr0`, packed `argb`/`abgr`/`rgb24`/`bgr24`, `rgb48`/`bgr48`, `rgba64`/`bgra64`, `rgba`/`bgra`, and the `gbrp`/`gbrap` family at 8–16 bits plus `gbrpf32`/`gbrapf32`; no YUV, no gray). Frames run here only in the eight-bit layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr`, `gbrp`.

Negotiation matches native on every accepted source with zero refusals, same as `colorchannelmixer`: YUV/gray/nv12/nv21 sources convert to `rgb24`, `yuva420p` picks `argb`, the packed RGBA sources keep their own format, `gbrp` stays `gbrp`, and the `yuvj` sources pick `rgb24`.

## Refused forms

- `enable=`: `Colorlevels timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and runtime commands (`AV_OPT_FLAG_RUNTIME_PARAM`, `ff_filter_process_command`).
- Runtime commands (`rimin`…`aomax`, `preserve`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `colorlevels runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported colorlevels option`.
- Frames in a format outside the executable set (`0rgb`/`0bgr`/`rgb0`/`bgr0`/`gbrap`/high-depth picks), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work.

## Unsupported scope and divergences

- 16/64-bit, `gbrap`, padded-RGB and f32 negotiated formats have no frame storage here; the executable table covers the seven eight-bit layouts only.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.
- On `gbrp`, negative `rimin`/`rimax`/`bimin`/`bimax` (and the unused `aimin`/`aimax`) trigger native's auto min/max scan over plane 0 at plane-index byte offsets, which reads stride padding — heap-dependent undefined behavior. This port performs the same literal index math and skips reads past the stored plane; only `gimin`/`gimax` (offset 0) and the alpha range are byte-exact there. The packed formats' scans are exact.
- Native's `DO_COMMON` seeds slice dst pointers with `src_linesize*slice_start` (an FFmpeg bug): multi-threaded slices on non-writable frames with mismatched strides write rows at wrong offsets. This port is single-slice and always yields the single-threaded result; the differential suite pins native to one filter thread.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Evidence

- `tests/unit/video-colorlevels.test.ts` — option parsing, an independent naive restatement of the kernel on every executable layout (including the auto scans and all preserve modes), and refusal coverage.
- `tests/differential/video-colorlevels.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths plus negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in shared negotiation cases.
