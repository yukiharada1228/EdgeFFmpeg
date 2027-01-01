# blackdetect, freezedetect and scdet video filters

Three metadata-only analysis filters: `blackdetect` reports (almost) black intervals, `freezedetect` reports frozen
video and `scdet` scores scene changes. They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`)
`libavfilter/vf_blackdetect.c` (with `vf_blackdetect.h`), `vf_freezedetect.c`, `vf_scdet.c` and `scene_sad.c`.
Provenance is in `packages/avfilter/NOTICE-BLACKDETECT`, `NOTICE-FREEZEDETECT` and `NOTICE-SCDET`; the descriptors are
`packages/avfilter/src/video-ops/{blackdetect,freezedetect,scdet}.ts` and the shared core is `packages/avfilter/src/video-detect.ts`.

Frames pass through unchanged (scdet with `sc_pass` drops the frames below its threshold). What the filters produce is
observable as:

- filter log lines: the executors take a `VideoFilterReport`, and on the CLI every line becomes a `filter-log`
  diagnostic `[<instance>] <text>` (Native's `[Parsed_blackdetect_0 @ 0x...]` context without the address), the same
  sink as psnr and ssim (`packages/avformat/src/filter-report.ts`);
- frame metadata: `VideoFrameData.metadata` of the output frames on the library paths, in `av_dict_set` order, as
  Native's `metadata=print` shows it.

## Options

Options follow `ff_filter_opt_parse`: positional values in AVOption order without the aliases that share the previous
offset, then `key=value` pairs. Each value is applied in order as `av_opt_set_dict` does, so the first failing value
wins, overridden ones included; a syntax error (`No option name near`) wins over every value. Statuses are Native's:
234 (`Unable to parse ...`, `Invalid argument`), 222 (`Result too large` for a value outside the range), 8 (`Option not found`)
and 176 for `enable=` (none of the three supports timelines; Native fails with `AVERROR_PATCHWELCOME` after applying
every option). Doubles go through `av_expr` with `default`/`max`/`min`/`none`/`all` (a NaN result is EINVAL), booleans
through `set_string_bool`, durations through `av_parse_time`.

| Filter | Positional order | Options |
|---|---|---|
| blackdetect | `d`, `picture_black_ratio_th`, `pixel_black_th`, `alpha` | `d`/`black_min_duration` (double seconds, `[0, DBL_MAX]`, 2), `picture_black_ratio_th`/`pic_th` (`[0,1]`, 0.98), `pixel_black_th`/`pix_th` (`[0,1]`, 0.10), `alpha` (bool) |
| freezedetect | `n`, `d` | `n`/`noise` (double `[0,1]`, 0.001), `d`/`duration` (duration, `[0, INT64_MAX]` microseconds, 2 s) |
| scdet | `threshold`, `sc_pass` | `threshold`/`t` (double `[0,100]`, 10), `sc_pass`/`s` (bool) |

Quoting inside option values and the generic `threads`, `thread_type` and `extra_hw_frames` options are refused.

## Behaviour

**blackdetect** (`filter_frame` under the default activate, `check_black_end`, `uninit`). `black_min_duration` is
`d / av_q2d(time_base)` truncated to int64 (saturating like `fcvtzs`). `pixel_black_th_i` at depth 8 is
`pix_th * 255` for a full-range frame and `16 + pix_th * 219` otherwise, truncated. A frame is full range when its
format is a yuvj member, when `alpha` is set, when the frame is marked JPEG range, or for gray: the graph gives every
non-regular-YUV link `AVCOL_RANGE_JPEG` (avfiltergraph.c), which is what the reference shows for gray (`pc`) and not
for rawvideo yuv420p, nv12 or converted yuv444p (`unknown`). The black ratio is the count of luma (or alpha) samples at
or below the threshold over `w * h`, compared with `>=`. The first black frame gets `lavfi.black_start`, the first
non-black frame after it `lavfi.black_end`, and an interval of at least `black_min_duration` logs
`black_start:<t> black_end:<t> black_duration:<t>` at INFO. An interval still open when the instance is disposed is
logged with the last frame's pts as its end (uninit's FIXME keeps that end). blackdetect slices rows and sums the
per-slice counters, so the thread count changes nothing (the tests compare Native at 1 and 5 filter threads).

**freezedetect** (`activate`, `is_frozen`, `set_meta`). Each frame after the first is compared with the reference
frame: the scene SAD over every plane `config_input` sized (`av_image_get_linesize` bytes, `h >> log2_chroma_h` rows
for planes 1 and 2, rounded down), `mafd = sad / count / 256`, frozen when `mafd <= noise`. The duration is
`av_rescale_q(pts - reference_pts, time_base, 1/1000000)`, or across a discontinuity (a missing pts or a pts before the
reference's) the frame count since the reference over the link frame rate. Once the duration reaches `d`,
`freeze_start` (the reference pts) is set on the first frozen frame and `freeze_duration`/`freeze_end` on the frame
that ends the freeze; every value is also logged as `lavfi.freezedetect.<key>: <value>`. A frame that is not frozen
becomes the reference (held by the converter and counted against its state budget).

**scdet** (`activate`, `get_scene_score`). Only plane 0 is compared (`nb_planes` is 1 for planar YUV and the count of
planes, 1, for every listed eight-bit format). `mafd = sad * 100 / count / 256`; the score is
`av_clipf(FFMIN(mafd, |mafd - prev_mafd|), 0, 100)`, so the minimum is narrowed to float before it is printed; the
first frame scores 0. Every frame gets `lavfi.scd.mafd` and `lavfi.scd.score` as `%0.3f` (ties to even on the exact
binary value, e.g. 26.5625 prints 26.562); a score at or above the threshold logs
`lavfi.scd.score: <score>, lavfi.scd.time: <t>` and sets `lavfi.scd.time`. With `sc_pass` only those frames pass.

Times are `av_ts2timestr` (`packages/avutil/src/timestamp.ts`). Only INFO lines are emitted: blackdetect's VERBOSE
configuration line and DEBUG frame lines are not, matching the CLI's default verbosity.

## Formats

`formats()` returns the Native lists in declared order (blackdetect's depends on `alpha`). Frames run in the eight-bit
layouts with frame storage:

- blackdetect: `gray`, `yuv420p`, `yuv422p`, `yuv444p`, `nv12`, `nv21`, `yuva420p` (`alpha=1`: `yuva420p`). RGB sources
  negotiate `yuv444p`; RGBA sources, and gray or RGB sources with `alpha=1`, negotiate `yuva444p`, which is refused by name before output.
- freezedetect: `yuv420p`, `yuv422p`, `yuv444p`, `gray`, `nv12`, `nv21`, `rgb24`, `bgr24`, `argb`, `rgba`, `abgr`, `bgra`, `yuva420p`, `gbrp` (every source keeps its format).
- scdet: `rgb24`, `bgr24`, `rgba`, `abgr`, `bgra`, `gray`, `yuv420p`, `yuv422p`, `yuv444p` (`gbrp` negotiates `rgb24`,
  `yuva420p` `rgba`, `nv12`/`nv21` `yuv420p`).

Sources of 9 to 16 bits have no frame storage and are refused before output (their `count_pixels16_c` and
`ff_scene_sad16_c` kernels are not ported).

## Paths and refusals

Role `rate` on the `actor` and `timed` paths, `chainOnly` and `refusesCommands`: the CLI reaches them through
`createTimedVideoBackend` with declared rawvideo input (`-vf` and single-chain `-filter_complex`, named instances
included); `createMediaBackend`, the linear, graph and stream paths, and timed graphs with several inputs, outputs,
split or join refuse them before any output opens. Also refused before output:

- an output `-frames:v`, `-t` or `-to` bound (`reportsFrames`): Native's filter keeps receiving frames past the bound,
  depending on its scheduling (with `-t 0.1` at 25 fps Native's blackdetect sees frame 3, a prefetching executor frame 4);
- two blackdetect instances in one graph (`uninitLog`): their uninit lines come in `avfilter_graph_free` order
  (instance 0, then the highest index down), which is not reproduced;
- `enable=` (Native's 176), generic thread options, quoting, runtime commands.

Downstream early ends (`trim`) and neighbours (`setpts`, `fps`, `tpad`, `format`, `hflip`) match Native, including the
interleaving of several detection filters' lines.

## Evidence

- `tests/unit/video-detect.test.ts`: option tables, aliases, ordering and statuses; the threshold, count, SAD, plane
  geometry and mafd formulas against naive restatements; blackdetect, freezedetect and scdet converters against
  independent state machines (metadata, logs, drops, references, discontinuities, uninit once); refusals (formats,
  budgets, short storage, allocation bound, invalid time base, cancellation, two uninit loggers).
- `tests/differential/video-detect.test.ts` against the pinned reference binary (`-filter_threads 1`):
  logs and `metadata=print` text on the actor and timed paths for 21 chains over 9 clips (gray, yuv420p, yuv422p,
  yuv444p, nv12, a 186-frame 50 fps clip for the default durations, 2- and 1-frame clips and a rounding tie); CLI
  framecrc and rawvideo bytes plus `filter-log` diagnostics on the producer and pull schedulers for 11 chains over 10
  inputs (testsrc with a fade and a frozen tail in yuv420p and rgb24, gray, nv21, bgr24, rgba, gbrp, yuva420p, argb and
  an empty input) and named `-filter_complex` instances; negotiation from 18 sources for the four option sets; option
  errors with Native's statuses and the refusals above.
