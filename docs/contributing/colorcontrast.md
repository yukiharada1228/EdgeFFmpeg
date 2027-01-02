# colorcontrast video filter

`colorcontrast` adjusts the contrast between the red-cyan, green-magenta and blue-yellow opponent pairs, with optional lightness preservation. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorcontrast.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORCONTRAST`; the descriptor is `packages/avfilter/src/video-ops/colorcontrast.ts`.

## Syntax

`colorcontrast[=rc:gm:by:rcw:gmw:byw:pl]`, or the named options in any order. Positional arguments fill the options in declaration order (seven slots).

| Option | Type | Notes |
|---|---|---|
| `rc`, `gm`, `by` | `AV_OPT_TYPE_FLOAT` | Red-cyan, green-magenta, blue-yellow contrast, `[-1,1]`, default `0` |
| `rcw`, `gmw`, `byw` | `AV_OPT_TYPE_FLOAT` | Weights of the three adjustments, `[0,1]`, default `0` |
| `pl` | `AV_OPT_TYPE_FLOAT` | Amount of lightness preservation, `[0,1]`, default `0` |

All options are expression-evaluated with `default/min/max/none/all` and stored as float32.

## Kernel

Per frame: the contrasts are halved (`gm*0.5f` …), `sum = gmw + byw + rcw` and `scale = 1.f/sum`. The slice loop runs only while `sum > FLT_EPSILON`; with the default zero weights every frame passes unchanged (native edits the writable frame in place). Per pixel `PROCESS(255.f)` runs in float32: the opponent differences `gd = g - (b+r)*0.5f` (likewise `bd`, `rd`), the nine shifted components `g0 = g + gd*gm`, `b0 = b - gd*gm`, …, the weighted mix `ng = av_clipf((g0*gmw + g1*byw + g2*rcw)*scale, 0, 255)`, then lightness preservation `lf = (max+min of rgb) / (max+min of the new rgb + FLT_EPSILON)` and `lerpf(n, n*lf, pl)`, stored with `av_clip_uint8`.

On the reference build every `x ± d*c` term compiles to `fmadd`/`fmsub`, the weighted mix to `fma(g2, rcw, fma(g0, gmw, g1*byw))`, `lerpf` to `fmadd`, and `av_clipf` to `fmaxnm`/`fminnm` (NaN clips to 0), verified in `vf_colorcontrast.o`. The port models them with `fma32`.

## Formats

`formats()` is the native `pix_fmts` list in declared order (the `vf_vibrance.c` list, 24 formats). Frames run only in `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr` (alpha bytes never written) and `gbrp`. Negotiation matches native on every accepted source with zero refusals, exactly as for vibrance.

## Refused forms

- `enable=`: `Colorcontrast timeline expressions are not implemented`; runtime commands are refused by the actors with `colorcontrast runtime commands are not implemented`.
- Any other option: `Unsupported colorcontrast option`; invalid values fail like native before output.
- Frames outside the executable set, malformed storage, budgets and invalid time bases fail explicitly; `AbortSignal` is checked per row.

## Unsupported scope

- The 16-bit kernels, the padded-RGB layouts and GBRAP are not ported.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The kernel is per pixel and in place, so native's slice count cannot change the output.

## Evidence

- `tests/unit/video-colorcontrast.test.ts` — option parsing, an independent restatement using the exact integer FMA on every executable layout (including the `sum <= FLT_EPSILON` pass-through), refusals and actor commands.
- `tests/differential/video-colorcontrast.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths, invalid options before output, and negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list.
