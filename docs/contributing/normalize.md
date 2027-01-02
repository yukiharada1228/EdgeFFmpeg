# normalize video filter

`normalize` stretches each RGB channel's input range to a target black and white point, optionally linking the channels and smoothing the range over previous frames. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_normalize.c` at `946fcce07b6dcd0331c8cc609192aeff5e1924f8`, with `AV_OPT_TYPE_COLOR` parsed by a port of `libavutil/parseutils.c` `av_parse_color`. Provenance is in `packages/avfilter/NOTICE-NORMALIZE`; the descriptor and kernel are `packages/avfilter/src/video-ops/normalize.ts`, and the option parsing is `packages/avfilter/src/video-ops/native-options.ts`.

## Syntax

`normalize[=blackpt:whitept:smoothing:independence:strength]`, or the named options in any order; a later value wins.

| Option | Type | Notes |
|---|---|---|
| `blackpt` | `AV_OPT_TYPE_COLOR` | default `black` |
| `whitept` | `AV_OPT_TYPE_COLOR` | default `white` |
| `smoothing` | `AV_OPT_TYPE_INT` | `[0, INT_MAX/8]`, default `0`; `history_len = smoothing + 1` frames |
| `independence` | `AV_OPT_TYPE_FLOAT` | `[0,1]`, default `1` |
| `strength` | `AV_OPT_TYPE_FLOAT` | `[0,1]`, default `1` |

Colours follow `av_parse_color`: an optional `#` or `0x` prefix, the string truncated to 127 characters and split at the first `@`; a hex body goes through LP64 `strtoul` (so leading blanks, a sign and a nested `0x` are accepted, and the value is truncated to 32 bits) and must be 6 or 8 characters; any other body is looked up case-insensitively in the 140-entry colour table. The alpha suffix (`0x` hex via `strtoul`, else a `strtod` fraction in `[0,1]`) is validated as in Native but unused by normalize. `random`/`bikeshed` (which call `av_get_random_seed`) and non-ASCII strings are refused. Numeric options follow `av_opt_set`. Failures raise Native's last line, `Error applying option 'x' to filter 'normalize': ...`, with status 234, 222 or 8.

## Kernel

Per frame: the min and max of each channel (R, G, B); the values are pushed into six uint16 history rings whose uint64 sums give the float32 smoothed range `sum / (float)count`; the linked range is `FFMIN3`/`FFMAX3` of the smoothed values as the reference compiles them. For each channel the input range is mixed with the linked range by `independence`, the output range is `[blackpt, whitept]` (scaled as `pt + (pt & 1)` at depth 8) mixed with the original range by `strength`, and a lookup table maps `[min.in, max.in]` linearly, `(in - min) * scale + min.out + 0.5f` truncated and clipped with `av_clip_uintp2`. When the smoothed range is empty every entry is `min.out` stored through `uint16_t`, which the eight-bit store truncates (so `blackpt=white` writes 0, as in Native). Alpha is copied.

The reference build (Apple clang, arm64) contracts `a*x + b*(1-x)` into `fmadd(a, x, round(b*(1-x)))` for the smoothed and output ranges and the table entry into `fmadd(in-min, scale, min.out)` followed by a separate `+ 0.5f` (verified in `vf_normalize.o`); the port uses `fusedMultiplyAdd` at exactly those sites. `(int)` conversions use arm64 `fcvtzs` saturation.

## Formats

`formats()` is the native `pixel_fmts` list in declared order (24 formats). Frames run in the seven eight-bit members with frame storage here: `rgb24 bgr24 argb rgba abgr bgra gbrp` (packed layouts via `ff_fill_rgba_map` offsets, `gbrp` as G, B, R planes). From every accepted source Native picks one of them (YUV, gray and semiplanar sources convert to `rgb24`, `yuva420p` to `argb`), so there are no refusals; the 16-bit, padded-RGB and `gbrap` kernels are not ported.

## State and paths

One state per filter instance (the activation actors build one per node, the timed executor one per opened stream) holds the history rings, their sums and the frame counter; the history is allocated on the first frame and bounded by `maxStateBytes` (else `maxFrameBytes`). The operator is flagged for the `actor` and `timed` paths only; the scoped linear, graph and stream paths keep no per-node state and reject it.

## Refused forms

- `enable=` (`Normalize timeline expressions are not implemented`); Native declares `TIMELINE_INTERNAL`.
- Runtime commands (`refusesCommands`) and the generic thread options.
- The media backend's linear, graph and stream paths.
- Unsupported frame formats, malformed planes, frames over `maxFrameBytes` and invalid time bases fail with explicit errors. The `AbortSignal` is checked per row.

## Evidence

- `tests/unit/video-normalize.test.ts`: option and colour parsing (the whole colour table, strtoul/strtod corners, statuses), an independent restatement over several frames with every smoothing/linking/strength case, refusals and the actor path.
- `tests/differential/video-normalize.test.ts`: byte-exact rawvideo and framecrc on the producer (actor) and pull (timed) schedulers for every executable format and option form, after implicit conversions, in chains, behind split, with trim and frame limits; Native's option errors before any output; negotiation on all accepted sources.
