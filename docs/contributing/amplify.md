# amplify video filter

`amplify` amplifies the difference between a frame and the mean of the surrounding frames. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_amplify.c` at `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. Provenance is in `packages/avfilter/NOTICE-AMPLIFY`; the descriptor, kernel and converter are `packages/avfilter/src/video-ops/amplify.ts`.

## Syntax

`amplify[=radius:factor:threshold:tolerance:low:high:planes]`, or the named options in any order; a later value wins.

| Option | Type | Notes |
|---|---|---|
| `radius` | `AV_OPT_TYPE_INT` | `[1,63]`, default `2`; the window holds `2*radius+1` frames |
| `factor` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `2` |
| `threshold` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `10` |
| `tolerance` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `0` |
| `low` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `65535`; limit for negative differences |
| `high` | `AV_OPT_TYPE_FLOAT` | `[0,65535]`, default `65535`; limit for non-negative differences |
| `planes` | `AV_OPT_TYPE_FLAGS` | default `7`, no constants; the declared `0..15` range is not enforced for flags |

Values follow `av_opt_set` (see [edgedetect.md](edgedetect.md) for the flag rules); failures raise Native's `Error applying option 'x' to filter 'amplify': ...` with status 234, 222 or 8.

## Kernel

`AMPLIFY_SLICE(uint8_t, int, CLIP8)` on the window, the centre frame being `in[radius]`: planes whose bit is clear are copied from the centre; for every other sample the int sum over the window is scaled by `1.f/nb_inputs`, `diff = src - avg`, and when `tolerance < |diff| < threshold` the output is `av_clip_uint8(lrintf(src + copysignf(fminf(|diff|*factor, limit), diff)))`, where `limit` is `(int)high` for `diff >= 0` and `(int)low` otherwise; else the sample is copied. Every operation is float32; `vf_amplify.o` has no fused multiply-add on this path, and `lrintf` rounds half to even.

## Frames and timestamps

`filter_frame` stores the first `2*radius+1` frames without output. Each later frame drops the oldest, joins the window and produces one new frame carrying the properties of the oldest remaining frame (`av_frame_copy_props(out, frames[0])`: its pts and duration) and the amplified centre. There is no flush: after `N` input frames Native has output `max(0, N - 2*radius - 1)` frames, and the input status passes through unchanged.

The operator has the `rate` role (it holds frames and its output lags its input), so it runs on single-input chains of the `actor` and `timed` paths (`chainOnly`). Its converter implements `push`/`end` for the timed executor and `activate` (Native's default activation: consume frames through `filter_frame` until one produces output, then forward the input status or request a frame) for the actors. It reads the frame events it holds through the `event` accessor of `VideoRateConverterOptions`, which both executors pass; held frames are bounded by `maxStateBytes`. Native slices the kernel by rows; every sample is independent, and Native's `-filter_threads 1` and `4` give identical bytes.

## Formats

`formats()` is the native `pixel_fmts` list in declared order (61 formats). Frames run in the six eight-bit members with frame storage here: `gray yuv420p yuv422p yuv444p gbrp yuva420p` (the alpha plane of `yuva420p` is plane 3, copied unless bit 3 is set). From the packed-alpha sources (`argb rgba abgr bgra`) Native picks `gbrap`, which is refused by name before any output; every other accepted source matches.

## Refused forms

- `enable=` (`Amplify timeline expressions are not implemented`); Native declares `TIMELINE_INTERNAL`.
- Runtime commands (`refusesCommands`) and the generic thread options.
- Graphs with split or several outputs (`chainOnly`) and the media backend paths.
- Frames without a timestamp, window frames that change format or size, frames over `maxFrameBytes` and malformed planes fail with explicit errors. The `AbortSignal` is checked per row.

## Evidence

- `tests/unit/video-amplify.test.ts`: option parsing with statuses, an independent restatement of the kernel on every executable format, radius and limit, the converter's buffering, stamps, releases, budgets and activation, and the actor path.
- `tests/differential/video-amplify.test.ts`: byte-exact rawvideo and framecrc on the producer (actor) and pull (timed) schedulers for every executable format and option form, inputs of 1..6 frames around the window, tpad/fps/trim/format/hflip chains and frame limits, Native's thread-count independence, Native's option errors before any output, and negotiation on all accepted sources.
