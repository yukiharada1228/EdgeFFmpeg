# vibrance video filter

`vibrance` boosts or alters saturation, weighting the boost by each pixel's existing saturation. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_vibrance.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-VIBRANCE`; the descriptor is `packages/avfilter/src/video-ops/vibrance.ts`.

## Syntax

`vibrance[=intensity:rbal:gbal:bbal:rlum:glum:blum:alternate]`, or the named options in any order. Positional arguments fill the options in declaration order (eight slots).

| Option | Type | Notes |
|---|---|---|
| `intensity` | `AV_OPT_TYPE_FLOAT` | `[-2,2]`, default `0`; expression-evaluated with `default/min/max/none/all` |
| `rbal`, `gbal`, `bbal` | `AV_OPT_TYPE_FLOAT` | Per-channel balance, `[-10,10]`, default `1` |
| `rlum`, `glum`, `blum` | `AV_OPT_TYPE_FLOAT` | Luma coefficients, `[0,1]`, defaults `0.212656`, `0.715158`, `0.072186` (stored as float32) |
| `alternate` | `AV_OPT_TYPE_BOOL` | Flips the sign of the saturation term, default `0` |

## Kernel

Per frame: `gintensity = intensity*gbal` (likewise blue, red) and `s = (alternate ? 1 : -1) * FFSIGN(gintensity)`. Per pixel, all float32 on samples scaled by `1.f/255.f`: `saturation = max(r,g,b) - min(r,g,b)`, `luma = g*glum + r*rlum + b*blum`, `c = 1 + gintensity*(1 - s*saturation)`, `g = lerpf(luma, g, c)`, then `av_clip_uint8(g*255.f)`.

The reference build (arm64) contracts `luma` to `fma(b, blum, fma(g, glum, r*rlum))`, `c` to `fma(gintensity, fma(-s, saturation, 1), 1)` and `lerpf` to `fma(g - luma, c, luma)`, in the scalar and NEON loops alike (verified in `vf_vibrance.o`). `fma32` in `color-adjust.ts` gives the single float32 rounding: binary64 evaluation is exact up to one rounding for binary32 operands, and the rare binary32-midpoint case goes to the exact integer FMA. The float-to-int conversion is arm64 `fcvtzs` (saturating, NaN to 0) followed by `av_clip_uint8`.

## Formats

`formats()` is the native `pix_fmts` list in declared order (24 formats): packed RGB/RGBA at 8/16/64-bit, `0rgb 0bgr rgb0 bgr0`, and the GBRP/GBRAP family at 8–16 bits. Frames run here only in the seven eight-bit layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr` (via `ff_fill_rgba_map` offsets, alpha copied) and `gbrp` (G,B,R planes).

Negotiation matches native on every accepted source with zero refusals: YUV/gray/nv sources convert to `rgb24`, `yuva420p` to `argb`, and packed RGB sources and `gbrp` keep their format.

## Refused forms

- `enable=`: `Vibrance timeline expressions are not implemented`. Native declares timeline support and `process_command`; `refusesCommands` makes the activation actors reject every command with `vibrance runtime commands are not implemented`.
- Any other option: `Unsupported vibrance option`; out-of-range or unparsable values fail like native before any output is opened.
- Frames outside the executable set, malformed planes or strides, budgets over `maxFrameBytes` and invalid time bases fail with explicit errors. `AbortSignal` is checked per row.

## Known differences

- When the input frame is not writable (after `split`, or any frame another consumer still references) and native runs more than one slice job, `vibrance_slice8` offsets its GBRP source pointers by the output frame's linesize instead of the input's, so every slice after the first reads the wrong rows (or memory outside the plane). This port always reads the correct rows, which equals native with one slice job (`-filter_threads 1`, `-filter_complex_threads 1`) or with a writable input. The packed kernel uses the right linesize and is unaffected. The graph and stream differential tests pin one complex-graph thread for this reason.
- The 16-bit kernels (`vibrance_slice16`, `vibrance_slice16p`), the padded-RGB layouts and GBRAP are not ported.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-vibrance.test.ts` — option parsing, `fma32` against the exact integer FMA (random and constructed midpoint cases), an independent naive restatement on every executable layout, refusals and actor commands.
- `tests/differential/video-vibrance.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths, invalid options before output, and negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in the shared negotiation cases.
