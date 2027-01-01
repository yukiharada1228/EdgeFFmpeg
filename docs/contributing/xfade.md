# xfade video filter

`xfade` cross-fades one video into another: frames of the first input pass until `offset`, then for `duration` each frame of the first input is blended with the next frame of the second input by a transition, then the second input continues with its timestamps shifted to follow the first. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/vf_xfade.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-XFADE`. The descriptor is `packages/avfilter/src/video-ops/xfade.ts`, the kernels and activate logic are in `packages/avfilter/src/video-xfade.ts`, and the float32 and host libm arithmetic is in `packages/avfilter/src/xfade-libm.ts`.

```
ffmpeg -f rawvideo ... -i a.raw -f rawvideo ... -i b.raw \
  -filter_complex '[0:v][1:v]xfade=transition=fade:duration=1:offset=4[out]' -map '[out]' -c:v rawvideo -f framecrc out
```

## Paths

xfade has the new `transition` role: two inputs, one output and Native's own `activate`, with no frame synchronisation. It runs on the activation actors and the timed executor, so on `createTimedVideoBackend` with every scheduler (`activation`, `read-frames`, `queued` use the actors; `pull`, `scheduled`, `producer` use the timed executor). The linear, frame-graph and replay paths (`createMediaBackend`) reject it as an unsupported filter before any input opens.

- **Actors.** One instance per node gets `activate(ports, wanted)` once per activation with both input links. A port is `ff_inlink_check_available_frame` plus `ff_inlink_peek_frame` (the new link `peek()`), `ff_inlink_consume_frame`, `ff_inlink_acknowledge_status` and `ff_inlink_set_status`. The outcome forwards a frame with a new pts, blends a pair, sets the output status, requests one input or re-schedules the node (`ff_filter_set_ready`). A closed output closes both inputs (`FF_FILTER_FORWARD_STATUS_BACK_ALL`).
- **Timed executor.** The same instance per opened stream runs with an always-wanting output. Each request pulls one event from that input stream. An input the instance closes (the first input after the transition) is returned and stops being read.

## Syntax

`xfade[=transition:duration:offset:expr]`, or named options in any order, last value wins.

| Option | Type | Notes |
|---|---|---|
| `transition` | `AV_OPT_TYPE_INT` with unit constants | Default `fade`. Only an exact constant name is accepted. xfade has 59 constants, so `set_string_number` overflows its 64-entry `const_values` array for anything else (numbers included). The status is 176, `Not yet implemented in FFmpeg, patches welcome`, as on the pinned binary. |
| `duration` | `AV_OPT_TYPE_DURATION` | Default `1`, range `[0, 60]` s (222 `Result too large` outside), through `av_parse_time`. |
| `offset` | `AV_OPT_TYPE_DURATION` | Default `0`, any int64 microseconds, may be negative. |
| `expr` | string | Used only by `custom`; kept and ignored otherwise. |

Statuses and messages match Native: 8 for unknown options, 222 for out-of-range durations, 234 for malformed durations and positional overflow, 176 for `enable=` (`Timeline ('enable' option) not supported with filter 'xfade'`) and for invalid transition values.

## Configuration

`config_output` runs in the timed planner, so its failures stop the command before any output opens. They come in Native's order, with Native's messages and EINVAL (exit 234):

- sizes differ: `First input link main parameters (size WxH) do not match ...` (`geometry`, during negotiation);
- time bases differ: `First input link main timebase (a/b) do not match ...`;
- the first input has an unknown frame rate: `The inputs needs to be a constant frame rate; ...`;
- frame rates differ: `First input link main frame rate ... do not match ...`;
- `transition=custom` without `expr`: `Failed to configure output pad on Parsed_xfade_N`.

The output keeps the first input's time base, frame rate and sample aspect ratio. `offset` is rescaled with `av_rescale_q(offset, AV_TIME_BASE_Q, time_base)` at the first frame, and `duration_pts` is `av_rescale_q(duration, ...)`, or 0 when `duration` is 0.

## Activate

`createXfadeActivator` ports `xfade_activate` and `forward_frame` line by line:

- The first peeked frame fixes `start_pts = pts + offset`. Earlier frames pass unchanged.
- From `start_pts` on, each first-input frame is consumed together with the next second-input frame. `inputs_offset_pts` is latched from the first pair as `pts - b->pts`. The blended frame copies the first frame's properties and gets `s->pts`.
- Once `pts - start_pts > duration_pts`, that pair is still blended, the first input gets EOF (`ff_inlink_set_status`), and the second input's frames are forwarded with `pts + inputs_offset_pts`.
- If the first input ends first (before or during the transition), the second input continues. If no pair was blended, `inputs_offset_pts = -first pts`, so the second input restarts at 0, as Native does.
- If the second input ends when a pair is needed, the output gets EOF with the first input's current pts.
- The second input's EOF timestamp, plus the offset, ends the output.
- `progress = av_clipf(1.f - (float)(pts - start_pts) / duration_pts, 0, 1)`. The int64 values are converted to float first. With `fmaxnm`, a NaN from `duration 0` clips to 0.

Frames without timestamps are refused at run time, because Native's int64 arithmetic on `AV_NOPTS_VALUE` is not reproduced.

## Kernels

The ported transitions are `fade`, `wipeleft`, `wiperight`, `wipeup`, `wipedown`, `slideright`, `slidedown`, `circlecrop`, `rectcrop`, `distance`, `fadeblack`, `fadewhite`, `smoothleft`, `smoothright`, `smoothup`, `smoothdown`, `circleopen`, `circleclose`, `vertopen`, `vertclose`, `horzopen`, `horzclose`, `dissolve`, `pixelize`, `hblur` and `fadegrays`. They use the 8-bit macros over every plane (all 4:4:4 or gray). Every float operation rounds to float32, and `float -> uint8_t` is `fcvtzs` plus `strb`.

The arm64 reference object `vf_xfade.o` was disassembled to find which operations clang contracts to `fmadd`, and these are modelled with a correctly rounded float32 `fmaf` (round-to-odd in double, checked against the BigInt `fusedMultiplyAdd`):

- `mix(a, b, m) = fmadd(a, m, (1-m)*b)`;
- `smoothstep` as `t*t*fmadd(t, -2, 3)`, with the edge division in float and `fmaxnm`/`fminnm` clipping;
- the distance accumulation;
- the dissolve hash argument `fmadd(x, 12.9898f, y*78.233f)`;
- hblur's `size = 1 + (w/2)*prog`.

The smooth and circle families subtract `progress*2` through an exact fused negate. `hypotf` of integer operands is correctly rounded on the host (checked over a 601x601 grid), so it is `fround(sqrt(x*x + y*y))`.

`dissolve` (`frand`) and `circlecrop` call the host `sinf` and `powf`. On the darwin-arm64 reference these are not correctly rounded: `fround(Math.sin)` differs from the host `sinf` on 17% of dissolve arguments. `xfade-libm.ts` restates their evaluation from the host library the pinned ffmpeg links. For `sinf` that is the π/4 and 120 thresholds, the double-precision quadrant and table reductions, and the polynomials. For `powf(x, 3)` it is the 128-entry log2 table, the 128-entry exp2 reconstruction and the ARM fused operations. `tests/differential/xfade-libm.test.ts` compiles a probe against the host libm and compares it on every dissolve argument of a 1024x600 frame and about 49,000 `powf` operands. The dissolve hash is tabulated once per instance for the configured size. On the `linux-x64` numeric profile, `dissolve` is refused because glibc's `sinf` differs.

## Formats

`formats()` is Native's `pix_fmts` in declared order (25 entries: 4:4:4 YUV, YUVA, GBRP, GBRAP and gray at 8 to 16 bits), and every link of the filter shares it. The formats with storage here are `yuv444p`, `yuvj444p`, `gbrp` and `gray`:

- `yuv420p`/`yuv422p` sources convert to `yuv444p`, `rgb24` to `gbrp`, and `gray` stays `gray`;
- a `yuv420p` and a `gray` input together negotiate `gray`, as on Native;
- alpha sources negotiate `yuva444p` or `gbrap`, which are refused before output (`negotiates yuva444p, which is not implemented`).
- `yuvj444p` is untested: no graph here delivers `yuvj444p` frames to xfade. A `format=yuvj444p` in front fails at run time in the timed backend (`Invalid numeric pixel format`, for hstack too) and the rawvideo demuxer rejects `-pixel_format yuvj444p`, while Native runs. This is a limit of the backend, not of the xfade kernels.

The 16-bit kernels are not ported: no 9 to 16-bit member of the list has frame storage here.

## Refused forms

These are refused before any output opens (exit 1, `unsupported-filter`):

- `slideleft` and `slideup`. At progress 1, the first transition frame whenever `offset` falls on a frame, they read index `width` (or row `height`) of the first input, one sample outside the frame. Native's value then depends on its frame memory: the next row in a decoder frame, zero padding or the next row in a pool frame.
- `fadegrays` in `yuv444p`, `yuvj444p` and `gray`. Native reads the second input's luma and alpha rows with the first input's linesize (`yf1 = b->data[0] + y * a->linesize[0]`), so a decoded input next to a converted one gives stride-dependent results. The GBRP branch reads each frame with its own linesize and runs.
- `custom` with an `expr`, and the other 30 transitions (`radial`, the `diag*`, `*slice`, `wipe??`, `squeeze*`, `zoomin`, `fadefast`/`fadeslow`, `*wind`, `cover*` and `reveal*` families).
- `dissolve` on a numeric profile other than `darwin-arm64`.
- The generic `threads`, `thread_type` and `extra_hw_frames` options, quoted or escaped values and `/option` files.
- Runtime commands addressed to xfade (`refusesCommands`).

## Known limits

- The project has no `testsrc`, `color` or `concat` sources or filters, so xfade is compared with declared rawvideo inputs.
- The rawvideo muxer path rejects timestamps that go backwards under `-fps_mode passthrough`/`vfr`, where Native's muxer clamps them. An `offset` beyond the end of the first input, which restarts the second input at 0, therefore fails at run time under those modes. With the default `-fps_mode` it matches Native.

## Evidence

- `tests/unit/video-xfade.test.ts` checks:
  - an independent sample-by-sample restatement of every ported kernel (BigInt FMA) over 10 progress values, three formats and odd sizes, with padded input strides;
  - `fmaf` against the BigInt FMA;
  - the progress conversion;
  - option parsing, statuses and refusals;
  - `config_output` messages and negotiation;
  - a literal script of the activate branches;
  - an actor run with Native pts.
- `tests/differential/xfade.test.ts` compares with the pinned Native binary:
  - every ported transition at 12x8 and 7x5 in `yuv444p`, `gbrp` and `gray` (rawvideo and framecrc; activation and pull schedulers), and at 64x48;
  - 15 timing profiles (offsets before, at, between and after frames, negative offset, duration 0 and 60, first input ending early, second input ending during the transition, an NTSC clock) on all six schedulers;
  - negotiation of mixed inputs, neighbouring filters, split sources and chained transitions over three inputs;
  - an empty second input;
  - option and configuration errors (status, message, no output opened);
  - the refusals and the media backend rejection.
- `tests/differential/xfade-libm.test.ts` compares the host `sinf`/`powf` restatement with the host library.
- `tests/unit/video-operator-registry.test.ts` runs the registered examples on the actor and timed paths, and checks the `transition` role validation.
