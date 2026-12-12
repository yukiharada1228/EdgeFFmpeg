# colorchannelmixer video filter

`colorchannelmixer` mixes the R/G/B/A channels with a 4×4 gain matrix and can preserve a chosen color metric while blending. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorchannelmixer.c`, `libavfilter/colorchannelmixer_template.c` and `libavfilter/preserve_color.h` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORCHANNELMIXER`; the descriptor is `packages/avfilter/src/video-ops/colorchannelmixer.ts`.

## Syntax

`colorchannelmixer[=rr:rg:rb:ra:gr:gg:gb:ga:br:bg:bb:ba:ar:ag:ab:aa:pc:pa]`, or the named options in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order — the sixteen gains, then `pc`, then `pa` (the seven `AV_OPT_TYPE_CONST` names of unit `preserve` take no shorthand slot).

| Option | Type | Range | Default |
|---|---|---|---|
| `rr` `rg` `rb` `ra` | `AV_OPT_TYPE_DOUBLE` | -2..2 | 1, 0, 0, 0 |
| `gr` `gg` `gb` `ga` | `AV_OPT_TYPE_DOUBLE` | -2..2 | 0, 1, 0, 0 |
| `br` `bg` `bb` `ba` | `AV_OPT_TYPE_DOUBLE` | -2..2 | 0, 0, 1, 0 |
| `ar` `ag` `ab` `aa` | `AV_OPT_TYPE_DOUBLE` | -2..2 | 0, 0, 0, 1 |
| `pc` | `AV_OPT_TYPE_INT` | 0..6 | 0 (`none`) |
| `pa` | `AV_OPT_TYPE_DOUBLE` | 0..1 | 0 |

The first letter of each gain names the **output** channel, the second the **input** channel: `rg` is the green gain feeding red. The gains and `pa` are `AV_OPT_TYPE_DOUBLE` through `filterDoubleOption`: an AVExpr expression evaluated as a double with `default` (the option's own default), `max`, `min`, `none` (0) and `all` (-1); the double result is range-checked and stored unrounded.

`pc` is `AV_OPT_TYPE_INT` with unit `preserve`. An exact `AV_OPT_TYPE_CONST` name resolves first through `av_opt_find`: `none`=0, `lum`=1, `max`=2, `avg`=3, `sum`=4, `nrm`=5, `pwr`=6 — so `pc=max` means P_MAX, not the range maximum. Anything else is an expression whose constant list keeps the unit constants ahead of `default`/`max`/`min`/`none`/`all` (duplicates preserved, first match wins): `pc=lum+1` is 2, `pc=max-1` is 1, `pc=all` is -1 and fails the 0..6 range check, `pc=2.5` rounds half to even to 2.

## Kernel

`config_output` builds sixteen 256-entry integer LUTs, `lut[out][in][v] = lrint(v * gain)` (round half to even on the double product). Each output channel sums the LUT lookups of the input channels — three terms plus the alpha term only when the format has alpha — as integers, then `av_clip_uintp2(…, 8)` saturates to 0..255. The alpha output is the same LUT sum over row `A` and is never preserve-processed.

With `pc > 0` the summed integers first go through the preserve-color path: each channel is clipped to `[0, 255]` as a float, `preserve_color` computes the input (`icolor`) and output (`ocolor`) metrics — `lum` = max+min, `max`, `avg` = (sum+1)/3, `sum`, `nrm` = sqrt of normalized squares, `pwr` = cbrt of normalized cubes — and `preservel` scales the clipped floats by `lin/lout` (with `lout <= 0` replaced by `1/(2*max)`). Each channel then blends `lerpf(raw, preserved, pa)` — all float32 — and rounds through `lrintf` before the final clip. Every C `float` operation is rounded to float32 (`Math.fround`) at the same points as native.

Packed formats read components at their `ff_fill_rgba_map` byte offsets (`rgb24` R=0/G=1/B=2, `bgr24` swapped, `rgba`/`bgra`/`argb`/`abgr` with alpha at 3 or 0); `gbrp` reads planes in native order G=data[0], B=data[1], R=data[2] and writes back to the same planes.

## Formats

`formats()` is the native `pix_fmts` list in declared order (27 formats: packed `rgb24`/`bgr24`/`rgba`/`bgra`/`argb`/`abgr`/`0rgb`/`0bgr`/`rgb0`/`bgr0`, `rgb48`/`bgr48`, `rgba64`/`bgra64`, the `gbrp`/`gbrap` family at 8–16 bits and the two `*f32le` layouts; no YUV, no gray). Frames run here only in the eight-bit layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr`, `gbrp`.

Negotiation matches native on every accepted source with zero refusals: YUV/gray/nv12/nv21 sources convert to `rgb24`, `yuva420p` picks `argb`, the packed RGBA sources keep their own format, `gbrp` stays `gbrp`, and the `yuvj` sources pick `rgb24` on linear chains.

## Refused forms

- `enable=`: `Colorchannelmixer timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and runtime commands (`AV_OPT_FLAG_RUNTIME_PARAM`, `ff_filter_process_command` which rebuilds the LUTs via `config_output`).
- Runtime commands (`rr`…`aa`, `pc`, `pa`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `colorchannelmixer runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported colorchannelmixer option`.
- Frames in a format outside the executable set (`0rgb`/`rgb0`/`gbrap`/high-depth/f32 picks), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work and per pixel row.

## Unsupported scope

- 16/64-bit, `*f32le`, `gbrap` and padded-RGB (`0rgb`/`rgb0`/`0bgr`/`bgr0`) negotiated formats have no frame storage here; the executable table covers the seven eight-bit layouts only.
- `enable=` timelines and runtime commands; native's `process_command` LUT rebuild is not implemented — parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Determinism

LUT entries use round-half-to-even `lrint` on the exact double product. The preserve-color path rounds every C `float` operation to float32; `sqrtf`/`cbrtf` map to `Math.sqrt`/`Math.cbrt` of the float32 input. No arithmetic profile involvement.

## Evidence

`tests/differential/video-colorchannelmixer.test.ts` runs `.build/reference/ffmpeg` at test time on macOS arm64 against the pinned reference (sha256 `1b86106f…ab92`). Its inputs combine ramps and 0/255 extremes with LCG noise:

- linear: 252 byte-exact frame comparisons over 7 formats × 3 sizes × 12 option descriptions covering every preserve mode;
- CLI: 64 rawvideo/framecrc outputs over 8 sources including implicit conversions;
- graph: 16 two-branch `filter_complex` outputs;
- stream: 8 replay/multi-input outputs;
- timed: 24 actor/timed outputs over both schedulers;
- 6 pre-output rejections and 73 negotiation checks.
