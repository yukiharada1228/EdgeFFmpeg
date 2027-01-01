# tmix video filter

`tmix` mixes each frame with the frames before it. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_mix.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-TMIX`; the descriptor and option parser are in `packages/avfilter/src/video-ops/tmix.ts`, the kernels and converter in `packages/avfilter/src/video-tmix.ts`. The `mix` filter (several inputs through framesync) is not registered.

## Syntax

`tmix[=frames:weights:scale:planes]`; after the first named option no positional value is accepted.

| Option | Type | Notes |
|---|---|---|
| `frames` | `AV_OPT_TYPE_INT` | default 3, range 1..1024 |
| `weights` | `AV_OPT_TYPE_STRING` | default `"1 1 1"`; tokens split on spaces and `|` (`av_strtok`), each read with `av_sscanf("%f")` |
| `scale` | `AV_OPT_TYPE_FLOAT` | default 0, range 0..32767 |
| `planes` | `AV_OPT_TYPE_FLAGS` | default 15; `+`/`-` terms, no range check (Native's flags rule) |

`parse_weights` scans at most `frames` tokens: later tokens are ignored (even unparsable ones); a token without a decimal prefix fails with `Invalid syntax for weights[i].` (EINVAL, 234); a partial scan (`2x`, `1e5e`) keeps its prefix; an `e` without exponent digits fails (musl's `scanexp` with `pok` 0). Missing weights repeat the last listed one (or 0 when none is listed). The listed weights are summed in float; `fast` stays set while every listed weight equals the first. With `scale` 0 the factor is `1 / sum` in float, else `scale`, which clears `fast` unless it equals `1.f / sum`. Other option errors keep Native's statuses: `Result too large` (222), `Invalid argument` (234), `Option not found` (8), `No option name near` (234).

## Kernels

`mix_frames` at depth 8 over every plane of the negotiated layout, byte by byte (`linesizes[p]` bytes per row, `AV_CEIL_RSHIFT` chroma heights), so planar, semi-planar and packed layouts all run. Planes outside `planes` copy the oldest frame of the window.

- Fast path (`fast`): a per-plane uint16 running sum kept across frames. Each sample adds the newest frame (times `frames` while only one unique frame has arrived), outputs `(sum + frames / 2) / frames` truncated to a byte, then subtracts `frames[max(0, frames - unique)]`. The stores wrap like the C uint16 array (`frames=300` overflows), and the sum always equals the window sum modulo 65536.
- Weighted path: `val += src * weight` in binary32, contracted to one `fmadd` per frame in frame order by the reference build, then `val * wfactor` in float and `lrintf`, which the reference `vf_mix.o` compiles to `frintx` plus a saturating `fcvtzs` to int64, narrowed to `int` before `av_clip_uint8`. An infinite factor (weights summing to 0) gives infinities and NaN, which that conversion maps to 0.

Rows are independent, so the slice count changes no byte (the differential tests still pin `-filter_threads 1`).

## Timing

A `rate` operator (`chainOnly`, `refusesCommands`) under the default activate (`tmix_filter_frame`). `frames=1` passes every frame through unchanged. Otherwise the first frame fills every window position (`av_frame_clone` references), later frames shift the window, and each arriving frame yields one fresh `ff_get_video_buffer` frame with the newest frame's pts and no copied properties (duration 0, no metadata). The output count equals the input count; the input status reaches the output unchanged with the link's current pts; the output keeps the input clock.

## Formats

`query_formats` takes every non-paletted, non-bitstream, native-endian format, so the input format is kept. The eight-bit layouts with frame storage on the timed path run: `yuv420p`, `yuv422p`, `yuv444p`, `gray`, `nv12`, `nv21`, `rgb24`, `bgr24`, `argb`, `rgba`, `abgr`, `bgra`, `yuva420p`, `gbrp`, `rgb8`, `bgr8`, `rgb4_byte`, `bgr4_byte` (`monow` negotiates `bgr4_byte`). With `frames` > 1 every other negotiated format (the 10/16-bit planar layouts, `rgb565le`, `ya8`, `rgb0`) is refused by name before output; `pal8` and the yuvj rawvideo inputs are refused by the timed planner. The 10/16-bit layouts have frame storage only on the linear path, where rate operators do not run, so the 9-16 bit and float kernels are a follow-up.

## Refused forms

- `enable=` (Native supports the timeline internally), runtime commands, the generic `threads`/`thread_type`/`extra_hw_frames` options, quoting and escapes.
- Hexadecimal, infinite and NaN weights, weights beyond 1e30 in magnitude, and weights whose binary64 value lies on a binary32 rounding boundary (where parsing to double first could round differently from musl's single rounding).
- The media backend (linear, frame-graph and replay paths) and graphs with several inputs, outputs, split or join filters (`chainOnly`).

## Paths

`actor` and `timed` (role `rate`), on the CLI through the timed backend with declared rawvideo input.

## Evidence

- `tests/unit/video-tmix.test.ts` — an independent restatement of both paths (window sum modulo 65536; exact software FMA per step, half-even rounding, int64 saturation and int narrowing) against the kernel on eight layouts and six option sets over sliding windows with padded strides; the weight scanner and option parser with Native statuses; the converter's window, pts, duration 0, frames=1 passthrough, status and releases; the descriptor.
- `tests/differential/video-tmix.test.ts` — byte-exact comparisons with the pinned reference binary (`-filter_threads 1`): 27 chains x 7 time profiles (input `-ss`, output `-t`, `-frames:v`, `-r`, `-fps_mode vfr`/`passthrough`) on the activation, pull, producer, read-frames, queued and scheduled schedulers in framecrc, rawvideo and framecrc with the filter time base (1260 rows), over testsrc and per-frame noise in nine layouts, four sizes (including 1x1 and odd sizes), three rates and 0-9 frames; the three scoped spellings on 360 sources (1080 rows); 20 option spellings; 16 option errors with Native's status and message; refusals before any output; negotiation for 30 rawvideo formats; per-frame MD5 versus Native framemd5.
