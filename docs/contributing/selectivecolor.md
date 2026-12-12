# selectivecolor video filter

`selectivecolor` adjusts colors in selectable ranges (reds, yellows, greens, cyans, blues, magentas, whites, neutrals, blacks) using CMYK-style adjustments. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_selectivecolor.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-SELECTIVECOLOR`; the descriptor is `packages/avfilter/src/video-ops/selectivecolor.ts`.

## Syntax

`selectivecolor[=correction_method:reds:yellows:greens:cyans:blues:magentas:whites:neutrals:blacks:psfile]`, or the named options in any order. Positional arguments fill the options in declaration order (eleven slots).

| Option | Type | Notes |
|---|---|---|
| `correction_method` | `AV_OPT_TYPE_INT` | `absolute` (0, default) or `relative` (1); expression-evaluated like other INT options with the unit consts first |
| `reds` … `blacks` | `AV_OPT_TYPE_STRING` | Nine ranges; each value is `sscanf`'d as up to four `%f` floats (cyan, magenta, yellow, black adjustments) |
| `psfile` | `AV_OPT_TYPE_STRING` | PostScript curve file — **refused** here (no filesystem) |

Each range string is scanned with sscanf `%f` semantics: leading whitespace skipped, the longest strtof subject sequence (decimal, hex float, `inf`/`infinity`, `nan(...)`) per conversion, first failure stops the scan and remaining components stay 0. Any range with all-zero components is not registered. Registered components must lie in `[-1,1]` (NaN passes, matching native's comparisons).

## Kernel

Per pixel the eight-bit kernel computes `min`/`max` per channel and a `range_flag` bitmask: `r==max`→reds, `r==min`→cyans, `g==max`→greens, `g==min`→magentas, `b==max`→blues, `b==min`→yellows, plus `is_white` (all >128), `is_neutral` (nonzero and not all ==max), `is_black` (all <128). Channels normalize by `1/255` float32.

For each registered range whose bit is set, `get_scale` returns an int weight: `max - mid_pred(r,g,b)` for reds/greens/blues, `mid_pred - min` for yellows/cyans/magentas, `(min<<1)-255` for whites, the `>>1` midpoint formula for neutrals, `255-(max<<1)` for blacks. Only positive weights apply.

`comp_adjust` runs in float32: `res = (-1-adjust)*k - adjust` (times `1-value` when `correction_method=relative`), clamped by `av_clipf` to `[-value, 1-value]`, multiplied by the int weight and `lrintf`'d (round half to even). Adjustments accumulate per channel (C→R, M→G, Y→B) and the result is `av_clip_uint8` saturated. Alpha passes through unchanged in the four-byte layouts.

## Formats

`formats()` is the native `pix_fmts` list in declared order (14 formats): `rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le`. Frames run here only in the six eight-bit packed layouts with frame storage: `rgb24`, `bgr24`, `rgba`, `bgra`, `argb`, `abgr`. Packed layouts use `ff_fill_rgba_map` byte offsets.

Negotiation matches native on every accepted source with zero refusals: YUV/gray/nv12/nv21 sources convert to `rgb24`, `yuva420p` picks `argb`, and the packed RGBA sources keep their own format.

## Refused forms

- `psfile=`: `Selectivecolor psfile loading is not implemented`.
- `enable=`: `Selectivecolor timeline expressions are not implemented`. Native declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` but has no `process_command`, so runtime commands fail there too; `refusesCommands` makes the activation actors reject any command with `selectivecolor runtime commands are not implemented`.
- Any other option: `Unsupported selectivecolor option`.
- Frames in a format outside the executable set (`0rgb`/`0bgr`/`rgb0`/`bgr0`, `rgb48le`/`bgr48le`/`rgba64le`/`bgra64le` and everything else), malformed planes or strides, budgets over `maxFrameBytes`, and invalid time bases fail with explicit errors. `AbortSignal` is checked per row.

## Unsupported scope

- The 16/64-bit kernels (`DECLARE_SELECTIVE_COLOR_FUNC(16)`) are not ported; only eight-bit packed formats run.
- `psfile` curve loading; `enable=` timelines and runtime commands; parameters are fixed at plan time.
- `nan` adjustment components take native's undefined `lrintf` path (modeled as 0 here); crafted midpoint decimals may differ from direct `strtof` rounding by one float32 ulp.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function. The registry test checks that the examples give the same output on every path.

## Evidence

- `tests/unit/video-selectivecolor.test.ts` — option/sscanf parsing, an independent naive restatement of the kernel on every packed layout, and refusal coverage.
- `tests/differential/video-selectivecolor.test.ts` — byte-exact comparisons with the pinned reference binary on all five paths plus negotiation.
- `tests/differential/video-negotiation.test.ts` — the transcribed `pix_fmts` list in shared negotiation cases.
