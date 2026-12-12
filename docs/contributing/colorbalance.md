# colorbalance video filter

`colorbalance` adjusts the color balance of shadows, midtones and highlights per channel pair (red/cyan, green/magenta, blue/yellow), optionally preserving lightness. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_colorbalance.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-COLORBALANCE`; the descriptor is `packages/avfilter/src/video-ops/colorbalance.ts`.

## Syntax

`colorbalance[=rs:gs:bs:rm:gm:bm:rh:gh:bh:pl]`, or the named options in any order. Later occurrences of an option win. Positional arguments fill the options in declaration order — the nine `AV_OPT_TYPE_FLOAT` gains, then `pl`.

| Option | Type | Range | Default |
|---|---|---|---|
| `rs` `gs` `bs` | `AV_OPT_TYPE_FLOAT` | -1..1 | 0 |
| `rm` `gm` `bm` | `AV_OPT_TYPE_FLOAT` | -1..1 | 0 |
| `rh` `gh` `bh` | `AV_OPT_TYPE_FLOAT` | -1..1 | 0 |
| `pl` | `AV_OPT_TYPE_BOOL` | 0..1 | 0 |

The middle letter names the tonal range: `s` shadows, `m` midtones, `h` highlights. The first letter names the adjusted channel: `r`/`g`/`b`. All nine gains are `AV_OPT_TYPE_FLOAT` through `filterFloatOption`: an AVExpr expression evaluated as a double with `default`/`max`/`min`/`none`/`all`, the double range-checked against [-1, 1] then stored float32. `pl` is `AV_OPT_TYPE_BOOL` through `filterBoolean` (accepts `0`/`1` and the usual boolean words).

## Kernel

Per pixel the R/G/B samples normalize to `[0,1]` by dividing by `max` (255) in float32, and `l = max(r,g,b) + min(r,g,b)` — the pre-balance lightness in `[0,2]`. Each channel then runs `get_component(v, l, shadows, midtones, highlights)`:

- `s *= clipf((0.333 - l) * 4 + 0.5, 0, 1) * 0.7` — shadows weight, ramp centred below `l = 1/3`.
- `m *= clipf((l - 0.333) * 4 + 0.5, 0, 1) * clipf((1 - l - 0.333) * 4 + 0.5, 0, 1) * 0.7` — midtones weight, a band around `l = 0.5`.
- `h *= clipf((l + 0.333 - 1) * 4 + 0.5, 0, 1) * 0.7` — highlights weight, ramp centred above `l = 2/3`.
- `v += s + m + h`, clipped to `[0,1]`.

With `pl=1` the adjusted channels go through `preservel`: the result is converted back to HSL (`h` hue 0..360, `s` saturation, lightness `l*0.5`) and rebuilt via `hfun` for R (n=0), G (n=8) and B (n=4), where `hfun` uses `fmodf(n + h/30, 12)` and a triangular `FFMIN3(k-3, 9-k, 1)` clamp. Every C `float` operation is rounded to float32 (`Math.fround`) at the same points as native; `fmodf` is exact on float32 inputs.

Packed formats read components at their `ff_fill_rgba_map` byte offsets and copy the alpha byte through; `gbrp` reads planes in native order G=data[0], B=data[1], R=data[2] and writes back to the same planes (native has no alpha plane there).

## Formats

`formats()` is the native `pix_fmts` list in declared order (24 formats: packed `rgb24`/`bgr24`/`rgba`/`bgra`/`argb`/`abgr`/`0bgr`/`0rgb`/`rgb0`/`bgr0`, `rgb48`/`bgr48`, `rgba64`/`bgra64`, and the `gbrp`/`gbrap` family at 8–16 bits; no YUV, no gray). Frames run here only in the eight-bit layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr`, `gbrp`.

Negotiation matches native on every accepted source with zero refusals: YUV/gray/nv12/nv21 sources convert to `rgb24`, `yuva420p` picks `argb`, the packed RGBA sources keep their own format, `gbrp` stays `gbrp`, and the `yuvj` sources pick `rgb24` on linear chains.

## Refused forms

- `enable=`: `Colorbalance timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and runtime commands (`AV_OPT_FLAG_RUNTIME_PARAM`, `ff_filter_process_command`).
- Runtime commands (`rs`…`bh`, `pl`, `enable`): `refusesCommands` makes the activation actors fail any command targeting the operator with `colorbalance runtime commands are not implemented`.
- Any other option, such as `threads`: `Unsupported colorbalance option`.
- Frames in a format outside the executable set (`0bgr`/`0rgb`/`rgb0`/`bgr0`/`gbrap`/high-depth picks), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked before work.

## Unsupported scope

- 16/64-bit, `gbrap` and padded-RGB (`0bgr`/`0rgb`/`rgb0`/`bgr0`) negotiated formats have no frame storage here; the executable table covers the seven eight-bit layouts only.
- `enable=` timelines and runtime commands; parameters are fixed at plan time.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Evidence

- `tests/unit/video-colorbalance.test.ts` — option parsing, an independent naive restatement of the kernel on every executable layout, and refusal coverage.
- `tests/differential/video-colorbalance.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths plus negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in shared negotiation cases.
