# colortemperature video filter

`colortemperature` adjusts colors to simulate a given color temperature, with an optional mix between the filtered and original output and optional lightness preservation. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colortemperature.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORTEMPERATURE`; the descriptor is `packages/avfilter/src/video-ops/colortemperature.ts`.

## Syntax

`colortemperature[=temperature:mix:pl]`, or the named options in any order. Positional arguments fill the options in declaration order (three slots).

| Option | Type | Notes |
|---|---|---|
| `temperature` | `AV_OPT_TYPE_FLOAT` | Color temperature in Kelvin, `[1000,40000]`, default `6500`; expression-evaluated |
| `mix` | `AV_OPT_TYPE_FLOAT` | Blend between filtered and source output, `[0,1]`, default `1` |
| `pl` | `AV_OPT_TYPE_FLOAT` | Amount of lightness preservation, `[0,1]`, default `0` |

## Kernel

`kelvin2rgb` converts the temperature to an RGB tint once per frame in float32: `kelvin = temperature/100`; for `kelvin <= 66` the green channel uses `0.3900816f*logf(kelvin) - 0.6318414f` (saturated to `[0,1]`), for `kelvin > 66` red/green use `powf` curves with `t = fmaxf(kelvin-60, 0)`; blue is `1` for `kelvin >= 66`, `0` for `kelvin <= 19`, else `0.5432068f*logf(kelvin-10) - 1.1962541f`.

Per pixel the `PROCESS` macro runs entirely in float32: tint multiply (`nr = r*color[0]` etc.), `mix` lerp (`lerpf(v0,v1,f) = v0 + (v1-v0)*f`), then lightness preservation — `l0 = max(r,g,b)+min(r,g,b)+FLT_EPSILON`, the same on the mixed values for `l1`, `l = l0/l1`, rescale `r = nr*l` etc. — and a final `preserve` lerp back toward the pre-ratio values. Results are `av_clip_uint8` saturated (x86 `cvttss2si` semantics: NaN/out-of-range truncate to `INT_MIN` → 0).

On the reference build (arm64) the multiply-subtract pairs in `kelvin2rgb` and `lerpf`'s multiply-add compile to `fmadd`; this port models them with `fusedMultiplyAdd` (exact single rounding), verified against `vf_colortemperature.o`.

## Formats

`formats()` is the native `pix_fmts` list in declared order (26 formats): packed RGB/RGBA at 8/16/64-bit, the padded-RGB formats (`0rgb 0bgr rgb0 bgr0`), the GBRP/GBRAP family at 8–16 bits plus f32. Frames run here only in the seven eight-bit layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr`, `gbrp`. Packed layouts use `ff_fill_rgba_map` byte offsets; `gbrp` uses plane order G,B,R with alpha-free three-plane processing.

Negotiation matches native on every accepted source with zero refusals: YUV/gray/nv12/nv21 sources convert to `rgb24`, `yuva420p` picks `argb`, `gbrp` keeps `gbrp`, and the packed RGBA sources keep their own format.

## Refused forms

- `enable=`: `Colortemperature timeline expressions are not implemented`. Native declares timeline support; `refusesCommands` makes the activation actors reject any command with `colortemperature runtime commands are not implemented`.
- Any other option: `Unsupported colortemperature option`.
- Frames in a format outside the executable set (all 16/64-bit, f32, padded-RGB and `gbrap` layouts), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked per row.

## Unsupported scope

- The 16-bit (`temperature_slice16`) and float (`temperature_slice32`) kernels are not ported; only eight-bit packed and `gbrp` run.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.
- `logf`/`powf` use double libm rounded to float32 (platform-libm-identical except crafted inputs); `l = l0/l1` uses double-then-float32 rounding which can differ from a true float32 division by one ulp on crafted midpoints.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-colortemperature.test.ts` — option parsing, an independent naive restatement of the kernel on every executable layout, and refusal coverage.
- `tests/differential/video-colortemperature.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths plus negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in shared negotiation cases.
