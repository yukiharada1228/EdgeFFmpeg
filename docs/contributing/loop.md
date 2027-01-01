# loop and aloop

`loop` repeats a span of video frames and `aloop` a span of audio samples
(Native `libavfilter/f_loop.c`), as in `-vf loop=loop=2:size=3:start=1` or
`-af aloop=loop=1:size=4000`. The video descriptor is
`packages/avfilter/src/video-ops/loop.ts` with the converter in
`packages/avfilter/src/video-loop.ts`; the audio descriptor is
`packages/avfilter/src/audio/aloop.ts`; both parse options with
`packages/avfilter/src/loop-options.ts`. Provenance is recorded in
`packages/avfilter/NOTICE-LOOP`.

## Syntax

| Option | Value | Default |
|---|---|---|
| `loop` | int -1 to INT_MAX (-1 loops without end) | 0 |
| `size` | int64 0 to INT16_MAX frames (`loop`) or INT32_MAX samples (`aloop`) | 0 |
| `start` | int64 -1 to INT64_MAX (frame index for `loop`, sample index for `aloop`; -1 disables it) | 0 |
| `time` | duration (`av_parse_time`), INT64_MIN to INT64_MAX microseconds | unset (INT64_MAX) |

- No shorthand is declared, so `ff_filter_opt_parse` takes the AVOption order
  `loop:size:start:time`; a fifth positional value fails with
  `No option name near`. A later value wins; whitespace and a trailing `:` are
  accepted (the `trim` scanner).
- Values follow `set_string_number`/`write_number`: decimal literals range
  checked as doubles and rounded with `llrint` (`loop=2.5` is 2), the words
  `default`, `max`, `min`, `none` and `all` (-1), `inf` (out of range) and
  `nan` (invalid). An INT64 equal to `(double)INT64_MAX` stores INT64_MAX
  (`start=max`). Other expressions (`size=1+1`, `2k`) are refused.
- Statuses of `loop`, before any input or output opens: 8 for unknown options,
  222 (`Result too large`) outside the ranges, 234 (`Invalid argument`) for
  unparsable values, 176 for `enable=`. `aloop` errors are `AudioFilterError`s.
- `size=0` only logs `Number of frames to loop is not set!` in Native; the
  filter then passes frames through (video: unchanged; audio: restamped, see
  below).

Because `start` defaults to 0, `time` only matters with `start=-1`.
`update_time` converts it once with `av_rescale_q(time, AV_TIME_BASE_Q, tb)`.

## loop

A video operator with the role `rate` on the activation actors and the timed
executor (`chainOnly`, `refusesCommands`), keeping its input clock, every
pixel format. `activate` is ported as written:

1. While not at EOF and fewer than `size` frames are held (or `loop` is 0, or
   `size` is 0), one input frame is consumed. `frame_count_out` already
   counts it, so `start=1` starts with the first frame. From the start frame
   (or the time threshold) the frame is stored and forwarded unchanged; its
   duration (one frame at the link rate, `av_rescale_q(1, 1/frame_rate, tb)`,
   when the frame has none) is added to the loop duration, which becomes the
   pts offset. Other frames pass with `pts + pts_offset - duration`.
2. The input EOF sets `size` to the frames held. A non-EOF status is
   acknowledged and ignored.
3. At EOF with `loop` 0 or nothing held, the output ends with
   `eof_pts + pts_offset` (the input link's current pts).
4. Before EOF, with room left or loops done, the input is requested while the
   output wants a frame (`FF_FILTER_FORWARD_WANTED`).
5. Otherwise, while loops remain and `size` frames are held, each activation
   emits the next stored frame with `pts + pts_offset` (own duration); after
   the last one `pts_offset` grows by the loop duration and `loop` counts
   down; at 0 the stored frames are freed. No input is consumed meanwhile.

`loop=-1` with a nonzero `size` may never end: the command planner refuses it
unless every output has a `-frames:v`, `-t` or `-to` bound
(`loop without end (loop=-1) is implemented only with an output -frames:v, -t or -to bound`;
the new descriptor member `unboundedOption` names the option in that message,
`stop=-1` when absent). Outputs are yielded lazily, so the bound stops the
loop. Frames without a duration on a link with an unknown frame rate (which
Native would rescale through a zero denominator) are refused.

At most `size` frames (plus the last forwarded one) are held, accounted like
`reverse`'s (8 bytes per frame entry, 96 scalar bytes) against the same state
budget, with the same `resource-budget` refusal.

### -fps_mode passthrough

Replayed frames can carry pts below earlier ones (after `setpts=3*PTS`, for
example). Native's `ffmpeg_mux.c` then raises the DTS to the previous one for
framecrc (`AVFMT_TS_NONSTRICT`: equal DTS stay) and ignores timestamps for
rawvideo (`AVFMT_NOTIMESTAMPS`). Both timed rawvideo muxers
(`multi-video-mux.ts`, `dynamic-video-mux.ts`) now apply that fix-up instead
of failing with `Invalid timed rawvideo output packet`; other -fps_mode
values never hand the muxer decreasing pts.

## aloop

An audio descriptor with `clock` and `retime` on the PCM CLI path (Native
frames, a silent planning pass before output, output time on the actual
timestamps; see [asetpts](asetpts.md) and [reverse](reverse.md)). The running
`pts` starts at 0 on the 1/sample_rate link, and `aactivate` is ported as
written:

1. `arequest_frame` first: while loops remain and `size` samples are held,
   `push_samples` emits up to 1024 samples from the FIFO at `current_sample`
   on the running pts; after the last sample `loop` counts down. Once loops
   are done the samples waiting in the second FIFO (the rest of the frame
   that completed the FIFO) leave as one frame.
2. Otherwise one input frame: before the start sample (`ignored + nb_samples
   > start`, or the time threshold) it passes on the running pts. From the
   start it fills the FIFO: the frame keeps its own pts and is truncated to
   the samples written (`min(nb_samples, size - held)`); the first such frame
   drains the samples before `start` from the FIFO and sets the running pts to
   its pts plus `start - ignored` plus the samples written, so a gap follows
   (`start=100` with 512-sample frames: frames 0@0, 512@512, 512@1024, 64@1536,
   then the loop at 1700). With `start=-1`, `start` becomes
   `sample_count_out - written`.
3. The first input EOF sets `size` to the samples held and retries.

`loop=0` or `size=0` passes every frame restamped from 0 (gapless).

A start sample more than `size` samples into its frame drains more than was
written and leaves the held count below zero; later frames may fill it up
(Native then loops normally), but if the input ends first Native's EOF replay
asks `ff_get_audio_buffer` for a negative count and fails with ENOMEM, unless
an output time limit closed the graph before the EOF reached `aloop`; its
filter thread also runs ahead of `-frames:a` limits. That end is refused,
decided one input frame ahead:
`aloop whose input ends while the loop holds a negative sample count (a start sample more than size samples into its frame) is not implemented`.

`loop=-1` with a nonzero `size` requires an output `-frames:a`, `-t` or `-to`
bound (`aloop without end (loop=-1) is implemented only with an output -frames:a, -t or -to bound`),
and the chain refuses a later step that waits for its input's end
(`areverse after the endless aloop is not implemented`; descriptor members
`unbounded` and `buffersInput`, chain field `unbounded`).

Memory: the FIFO holds at most `min(size, input)` samples and the waiting
FIFO one frame; `reserve()` declares them (1024-sample buffers, one frame,
96 state bytes) for `pcm-filter-memory.ts`, and `maxStateBytes` bounds both
FIFOs at run time. `count()` returns the upper bound
`input + loop * min(size, input)` for later steps' reservations.

Refused before output: FLAC and IMA input, automatic rate conversion,
non-stateless neighbours other than clock steps, gapped timestamps in a muxer
that may use them (`aloop timestamps with gaps, overlaps or reordering are not implemented for wav output`
for a float WAV, AIFF, AU); framecrc, raw PCM, integer PCM WAV and the data
hashes take them as Native writes them.

## Evidence

See [reverse](reverse.md#evidence): the two differential files cover both
filters (loop counts, start frames and samples inside and at frame
boundaries, time thresholds with start=-1, sizes beyond the input with EOF
replay, size 0 and loop 0 pass-through, endless loops under every output
bound, Native's ENOMEM rows, option errors). The unit tests compare the
converter and stream with independent restatements of `f_loop.c` and pin a
Native trace (`aloop=loop=1:size=100:start=300`: 100@0, 300@512, 100@700,
212@800).
