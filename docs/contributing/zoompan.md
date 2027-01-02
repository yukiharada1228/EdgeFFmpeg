# zoompan video filter

`zoompan` applies a zoom and pan (Ken Burns) effect: every input frame gives `d` output frames, each one a SWS_BICUBIC scale of a source region chosen by the `zoom`, `x` and `y` expressions to the `s` size, stamped in a `1/fps` clock. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_zoompan.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-ZOOMPAN`; the descriptor is `packages/avfilter/src/video-ops/zoompan.ts` and the converter `packages/avfilter/src/video-zoompan.ts`.

## Syntax

`zoompan[=zoom:x:y:d:s:fps]`, or the named options in any order. `z` is an alias of `zoom` (same field, so it takes no shorthand slot); later values override earlier ones. Values go through `av_get_token`, so `min(zoom+0.0015\,1.5)` reaches the expression as `min(zoom+0.0015,1.5)`.

| Option | Type | Default | Notes |
|---|---|---|---|
| `zoom`, `z` | string (expression) | `1` | evaluated per output frame, clipped to `[1,10]` |
| `x` | string (expression) | `0` | evaluated per output frame, clipped to `[0, max(iw - w, 0)]` |
| `y` | string (expression) | `0` | evaluated per output frame, clipped to `[0, max(ih - h, 0)]` |
| `d` | string (expression) | `90` | parsed and evaluated once per input frame (`av_expr_parse_and_eval`) |
| `s` | `AV_OPT_TYPE_IMAGE_SIZE` | `hd720` | `av_parse_video_size`; `none` stores 0x0, which leaves the output link at the input size while `out_w`/`out_h` stay 0 |
| `fps` | `AV_OPT_TYPE_VIDEO_RATE` | `25` | `av_parse_video_rate`; the output time base is `av_inv_q(fps)` |

Variables, in `var_names` order: `in_w`/`iw`, `in_h`/`ih`, `out_w`/`ow`, `out_h`/`oh`, `in` (input frame index), `on` (output frames so far), `duration` and `pduration` (the int `nb_frames` of this and the previous input), `in_time`/`it` (input pts in seconds, NaN without pts), `out_time`/`time`/`ot` (output pts in seconds), `frame` (index within the input's outputs), `zoom` and `pzoom`, `x`/`px`, `y`/`py`, `a` (`iw/ih`), `sar` (input link aspect, 1 when unset), `dar` (`a*sar`), `hsub`, `vsub`.

## Per-input and per-output steps

When an input frame is consumed: the size, index, `pzoom`, `px`, `py`, `pduration`, `a`, `sar`, `dar`, `hsub`, `vsub` variables are set, `zoom` resets to 1 and `x`/`y` to 0, and `d` is evaluated with a fresh expression state. `nb_frames` is the double truncated to int: out-of-range values saturate on darwin-arm64 (`fcvtzs`) and become `INT_MIN` on linux-x64 (`cvttsd2si`). A NaN `d`, or a `d` that does not parse, fails the frame with EINVAL (`Error while filtering: Invalid argument`, exit 234); an input without frames never evaluates `d`.

Each output frame (`output_single_frame`, at least one per input even when `nb_frames <= 0`):

1. `px`, `py`, `pzoom`, `pduration`, `in_time`, `out_time`, `frame` and `on` are set; `zoom` holds the previous output's value (1 for the first output of an input).
2. `zoom = av_clipd(eval(zoom), 1, 10)`; `w = (int)(iw * (1.0/zoom))`, `h = (int)(ih * (1.0/zoom))`.
3. `x = av_clipd(eval(x), 0, max(iw - w, 0))`, stored in the `x` variable, then truncated and aligned down to the chroma width step; `y` likewise after `x`.
4. The source region starts at `data[k] + py[k]*linesize[k] + px[k]` with `AV_CEIL_RSHIFT` chroma offsets; it is scaled from `w x h` to the output size with a fresh SWS_BICUBIC context in the negotiated format.
5. The output frame is stamped `frame_count++` and carries only the link's sample aspect ratio, colorspace and color range; its duration is 0 (fftools derives one from the output frame rate).
6. After the last output of the input, `px`/`py`/`pzoom`/`pduration` take the last values and the input frame is released.

`av_clipd` is `FFMIN(FFMAX(a, amin), amax)`: a NaN expression result becomes the minimum, so NaN zoom, x and y are well defined.

The EOF status passes on with its input timestamp unchanged: Native gives the inlink value to `ff_outlink_set_status` without rescaling it to `1/fps`.

## Activation

On the activation actors the converter runs Native's `activate`: the next output of the held input only while the output wants a frame, the first output of the next queued input whether or not it is wanted, else the input status once nothing is held, else a request. A Native call that finishes one input and starts the next in the same call is split over two calls here; the frames and their order are the same on a single chain. Pull executors push one input frame at a time and take its outputs lazily.

## Scaling

The crop is passed as plane views (no copy) to `resizeVideoFrame` of `packages/swscale`, the fixed-default bicubic scaler the scale filter uses, with the negotiated format as source and destination. Its arithmetic profile follows the run: `-cpuflags 0` selects the scalar C filters, otherwise the NEON-padded filters of the arm64 reference. Equal sizes take swscale's unscaled copy.

## Formats

`formats()` is the Native `pix_fmts` list in declared order: `yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva444p yuva422p yuva420p yuvj444p yuvj440p yuvj422p yuvj420p yuvj411p gbrp gbrap gray`. Frames run in `yuv420p`, `yuv422p`, `yuv444p`, `yuva420p`, `gbrp` and `gray`: yuv sources keep their format, nv12/nv21 convert to `yuv420p`, packed RGB (`rgb24`, `bgr24`) to `gbrp`, and gray stays gray. Packed RGBA sources negotiate `gbrap`, which is refused before output (`zoompan in pixel format gbrap is not implemented`), as is any other format outside the six.

## Errors and refusals

Native statuses and messages, before any output opens:

- Unknown option: `Error applying option 'foo' to filter 'zoompan': Option not found` (8).
- Bad `s` or `fps`: `Error applying option 's' to filter 'zoompan': Invalid argument` (234).
- Extra positional values: `No option name near '...'` (234).
- `enable=`: `Timeline ('enable' option) not supported with filter 'zoompan'` (176).
- `zoom`, `x`, `y` with an undefined name or unknown function (config_output, first failure in that order): the `eval.c` message, e.g. `Undefined constant or missing '(' in 'foo'` or `Unknown function in 'bar(1)'` (234). An empty expression is `Undefined constant or missing '(' in ''`.

Refused (exit 1, `unsupported-filter`) before output:

- Other expression parse failures whose Native message is not reproduced (for example `1+` or an unclosed parenthesis), and expressions over the evaluator limits.
- `threads`, `thread_type`, `extra_hw_frames` and `/option` file values.
- Formats outside the six executable layouts.
- The media backend's linear, frame-graph and replay paths, and timed graphs with several inputs, outputs, split or join filters (`chainOnly`).
- Runtime commands (`refusesCommands`; Native has no `process_command`).
- A source region below one pixel (`w` or `h` of 0, where Native's `sws_init_context` fails) fails the frame.

## Paths

`actor` and `timed` only (rate role, `chainOnly`): the CLI's activation, producer, read-frames, queued and scheduled schedulers run the activation actors (`activate`); the pull scheduler runs the timed executor (`push`/`end`).

## Evidence

- `tests/unit/video-zoompan.test.ts`: option parsing, expression error classification, `av_clipd` and int conversion semantics, an independent restatement of `output_single_frame` in every executable format, the activate protocol, d failures, budgets, dispose and planning.
- `tests/differential/video-zoompan.test.ts`: byte-exact CLI comparisons with the pinned reference on all six schedulers (both `-vf` and `-filter_complex`, framecrc and rawvideo, with and without `-cpuflags 0`), the default-size still-image recipes, saturated `d`, Native errors, inputs without frames, refusals and negotiation from every rawvideo source.
- `tests/differential/video-negotiation.test.ts`: the transcribed `pix_fmts` list in the shared negotiation cases.
