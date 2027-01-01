# framerate video filter

`framerate` converts a progressive video to another frame rate by blending neighbouring frames. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_framerate.c`, `framerate.h` and `scene_sad.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-FRAMERATE`; the descriptor and option parser are in `packages/avfilter/src/video-ops/framerate.ts`, the converter, blend kernel and scene score in `packages/avfilter/src/video-framerate.ts`.

## Syntax

`framerate[=fps:interp_start:interp_end:scene:flags]`; after the first named option no positional value is accepted.

| Option | Type | Notes |
|---|---|---|
| `fps` | `AV_OPT_TYPE_VIDEO_RATE` | default `50`; `av_parse_video_rate` (abbreviations, `a/b`, `a:b`, decimals, expressions); failures are `Unable to parse "fps" option value "..." as video rate` (EINVAL) |
| `interp_start` | `AV_OPT_TYPE_INT` | default 15, range 0..255 |
| `interp_end` | `AV_OPT_TYPE_INT` | default 240, range 0..255 |
| `scene` | `AV_OPT_TYPE_DOUBLE` | default 8.2, range 0..100 |
| `flags` | `AV_OPT_TYPE_FLAGS`, unit `flags` | default 1; constants `scene_change_detect` and `scd` (1); `+`/`-` terms |

Other option errors keep Native's statuses: `Result too large` (222; flags only for values that are not a valid set of 32-bit flags), `Invalid argument` (234), `Option not found` (8), `No option name near` (234). `enable=` fails like Native: `Timeline ('enable' option) not supported with filter 'framerate'` (176).

## Clock

`config_output`: the output time base is `av_reduce(gcd(src.num * fps.num, src.den * fps.den), src.den * fps.num, INT_MAX)` and the frame rate `fps` (25 fps input at `fps=60` gives 1/300).

## Conversion

A `rate` operator (`chainOnly`, `refusesCommands`) porting `activate` after `FF_FILTER_FORWARD_STATUS_BACK`. Arriving frames are rescaled into the output time base (`av_rescale_q`); frames without a pts and frames repeating the current pts are dropped with Native's warnings; the previous current frame becomes `f0`. A backward pts (`PTS discontinuity.`) restarts the output clock at the new frame and drops `f0`. Output `n` has pts `start_pts + av_rescale_q(n, 1/fps, time_base)` and is emitted while it is below `pts1` (below `pts1 + delta` once the input has ended):

- `interpolate = av_rescale(work_pts - pts0, 128, delta)` and `interpolate8 = av_rescale(work_pts - pts0, 256, delta)`;
- at or past 128, or `interpolate8 > interp_end`: a clone of `f1`; at or below 0, or `interpolate8 < interp_start`: a clone of `f0` (clones keep the frame's properties, duration included, with the new pts);
- otherwise, with `scd`, the pair's scene score (computed once per pair, `prev_mafd` updated only then) decides: a score below `scene` (always 0 without `scd`, so `scene=0` never blends) blends `f0` and `f1` with `blend_frames8_c`, `(f0 * (128 - i) + f1 * i + 64) >> 7` on every plane, into a fresh frame with `f0`'s properties; else the nearer frame (`f1` when `i > 64`) is cloned.

The scene score is `get_scene_score`: `ff_scene_sad_c` over plane 0, `mafd = sad * 100.0 / (w * h) / 256` in double, then `av_clipf(FFMIN(mafd, |mafd - prev_mafd|), 0, 100)` in float. At EOF a lone frame is emitted once; the output status then carries the input link's current pts unchanged (in the input time base, as in Native). Slices cover every blended row, so the thread count changes no byte (the differential tests still pin `-filter_threads 1`).

## Formats

`formats()` is `vf_framerate.c`'s `pix_fmts`. The eight-bit `yuv420p`, `yuv422p` and `yuv444p` run (yuvj links are untested end to end: the timed backend refuses `format=yuvj*` chains and yuvj rawvideo inputs before framerate runs); Native's picks from every executable source match (packed and planar RGB negotiate `yuv444p`, `nv12`/`nv21`/`yuva420p` `yuv420p`). Sources that negotiate `yuvj444p` from gray (`gray`, `monow`, `ya8`: no gray to yuvj conversion here) or a 9-12 bit layout are refused by name before output; the 9-16 bit layouts have frame storage only on the linear path, where rate operators do not run, so `blend_frames16_c` is a follow-up. 4:2:0 at an odd height is refused: `filter_slice` blends chroma rows `[0, h >> 1)`, leaving the last chroma row of each blended frame as uninitialised pool memory in Native.

## Refused forms

- Runtime commands, the generic `threads`/`thread_type`/`extra_hw_frames` options, quoting and escapes.
- The media backend (linear, frame-graph and replay paths) and graphs with several inputs, outputs, split or join filters (`chainOnly`).

## Paths

`actor` and `timed` (role `rate`), on the CLI through the timed backend with declared rawvideo input.

## Evidence

- `tests/unit/video-framerate.test.ts` — the option parser with Native statuses; the reduced output clock against a gcd restatement; the blend kernel and scene score against restatements on every storage layout; the converter against an independent restatement of the algorithm for up and down conversion, NTSC and fractional rates, the interpolation window, repeated and backward timestamps, scene changes and a lone frame (pts, durations, clone identity and blend bytes), with releases; the descriptor.
- `tests/differential/video-framerate.test.ts` — byte-exact comparisons with the pinned reference binary (`-filter_threads 1`): 28 chains x 7 time profiles on the activation, pull, producer, read-frames, queued and scheduled schedulers in framecrc, rawvideo and framecrc with the filter time base (1308 rows) over slowly changing testsrc (blends), testsrc inverted mid-stream (scene change) and per-frame noise (no blends), in eight source layouts, four sizes, three rates and 0-9 frames; the three scoped spellings (`fps=60`, `fps=24:scene=0`, defaults) on 320 sources (960 rows); 18 option spellings; 14 option errors with Native's status and message; refusals before any output (odd 4:2:0 heights included); negotiation for 26 rawvideo formats; per-frame MD5 versus Native framemd5.
