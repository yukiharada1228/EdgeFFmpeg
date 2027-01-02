# edgedetect video filter

`edgedetect` detects and draws edges with the Canny algorithm. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_edgedetect.c`, `edge_common.c` and `edge_template.c` (`DEPTH 8`) at `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. Provenance is in `packages/avfilter/NOTICE-EDGEDETECT`; the descriptor and kernel are `packages/avfilter/src/video-ops/edgedetect.ts`, and the shared AVOption parsing is `packages/avfilter/src/video-ops/native-options.ts`.

## Syntax

`edgedetect[=high:low:mode:planes]`, or the named options in any order. Positional arguments fill the options in declaration order; a later value of the same option wins.

| Option | Type | Notes |
|---|---|---|
| `high` | `AV_OPT_TYPE_DOUBLE` | `[0,1]`, default `50/255`; `init` stores `(uint8_t)(high*255+.5)` |
| `low` | `AV_OPT_TYPE_DOUBLE` | `[0,1]`, default `20/255`; stored the same way |
| `mode` | `AV_OPT_TYPE_INT` | `wires` (0, default), `colormix` (1), `canny` (2), or an expression over them; `llrint` after the range check |
| `planes` | `AV_OPT_TYPE_FLAGS` | default `7`; constants `y`/`g` 1, `u`/`b` 2, `v`/`r` 4 |

Values are parsed as `av_opt_set` does: expressions with the unit constants and `default`/`max`/`min`/`none`/`all`, a NaN result or parse failure is `EINVAL`, an out-of-range number is `ERANGE`. `planes` follows `set_string_number` for flags: terms are split at `+` and `-`, a signed term is or-ed into or cleared from the current value, an unsigned term replaces it, and `write_number` skips the declared `1..7` range for flags (only `-1.5 <= d <= 0xFFFFFFFF+0.5` with an integral value is required), so `planes=0`, `planes=8`, `planes=-1` (clears bit 0) and `planes=all` are accepted as in Native. Failures raise Native's last line, `Error applying option 'x' to filter 'edgedetect': Invalid argument | Result too large | Option not found`, with status 234, 222 or 8.

## Kernel

For each of the `nb_planes` planes (1 for `gray`, 3 otherwise) whose bit is set in `planes`: `ff_gaussian_blur_8` (the two border rows and columns copied, the 5x5 mask divided by 159), `ff_sobel_8` over the interior (`|gx|+|gy|` and the 16-bit fixed-point rounded direction of `get_rounded_direction`), `ff_non_maximum_suppression` into a zeroed buffer (clipped to uint8), and `ff_double_threshold` (above `high` kept, above `low` kept when any of the eight neighbours is above `high`, never on the border). In `colormix` mode each output sample is then `(edge + source) >> 1`. Unselected planes are copied. The gradients buffer is calloc'd in Native and its border is never written, so a zeroed per-plane workspace is equivalent.

## Formats

`formats(step)` is `query_formats` by mode: `wires` takes `gray`; `colormix` takes `gbrp gray`; `canny` takes `yuv420p yuv422p yuv444p gbrp gray`. Every member has frame storage here, so negotiation matches Native on all accepted sources with zero refusals (in colormix every non-gray source converts to `gbrp`; in canny RGB sources convert to `gbrp`, semiplanar and alpha sources to `yuv420p`).

## Refused forms

- `enable=` (`Edgedetect timeline expressions are not implemented`); Native declares `TIMELINE_GENERIC`.
- The generic `threads`, `thread_type` and `extra_hw_frames` options.
- Runtime commands (`refusesCommands`).
- Frames outside the mode's list, malformed planes or strides, frames or workspaces over `maxFrameBytes`, and invalid time bases fail with explicit errors. The `AbortSignal` is checked per plane.

## Paths

`linear`, `graph`, `stream`, `actor` and `timed`, all from the stateless `frame` function.

## Evidence

- `tests/unit/video-edgedetect.test.ts`: option parsing with statuses, an independent restatement of the pipeline on every mode, format, plane mask and size, refusals.
- `tests/differential/video-edgedetect.test.ts`: byte-exact comparisons with the pinned reference on all five paths (API, CLI rawvideo/framecrc with implicit conversions, filter_complex, replay streams, timed producer/pull), Native's option errors before any output, and negotiation in every mode.
- `tests/differential/video-negotiation.test.ts`: the default-mode list in the shared negotiation cases.
