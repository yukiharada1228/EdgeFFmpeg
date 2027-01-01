# reverse and areverse

`reverse` plays a video clip backwards and `areverse` an audio clip
(Native `libavfilter/f_reverse.c`), as in `-vf reverse` or `-af areverse`.
Both hold their whole input until it ends. The video descriptor is
`packages/avfilter/src/video-ops/reverse.ts` with the converter in
`packages/avfilter/src/video-reverse.ts`; the audio descriptor is
`packages/avfilter/src/audio/areverse.ts`. The activation driver shared with
`loop` is `packages/avfilter/src/video-frame-buffer.ts`. Provenance is recorded
in `packages/avfilter/NOTICE-REVERSE`.

## Syntax

Neither filter has private options (no AVClass): every value needs a key, and
only the AVFilterContext options exist.

| Case | Status (video) | Message |
|---|---|---|
| `reverse=1`, `reverse=:` (a value without a key) | 234 | `No option name near '<rest>'` |
| Unknown option | 8 | `Error applying option '<name>' to filter 'reverse': Option not found` |
| `enable=` (no timeline support) | 176 | `Timeline ('enable' option) not supported with filter 'reverse'` |

`reverse=` and `reverse= ` are accepted. The generic `threads`,
`thread_type` and `extra_hw_frames` options (which Native accepts) and
quoting are refused with `unsupported-filter`. The audio chain reports every
option error of `areverse` as an `AudioFilterError` before output, like the
other audio filters.

## reverse

`reverse` is a video operator with the role `rate` on the activation actors
and the timed executor (`chainOnly`, `refusesCommands`; see
[Video filter registry](video-filter-registry.md#roles) and [tpad](tpad.md)).
It keeps its input clock and takes every pixel format.

The converter ports `filter_frame` and `request_frame` under libavfilter's
default `activate`:

1. Queued input frames are consumed first; each is kept with its pts and
   `duration`.
2. The input status is acknowledged once no frame is queued. On EOF the first
   output frame leaves at once (`forward_status_change` calls
   `request_frame`); later frames leave only while the output wants one
   (`frame_wanted_out`), which is what the actors' `activate(port, wanted)`
   sees. The pull executors drain them in one `end`.
3. Output frame k is the input frame N-1-k stamped with the pts and duration
   of input frame k (`flush_idx`).
4. The output EOF timestamp is `guess_status_pts`: the input link's current
   pts, which is the input EOF timestamp, or the last consumed frame's pts
   when EOF carried none.
5. A non-EOF input status makes `request_frame` return it: the output takes
   that status without flushing (the timed executor passes an error end
   through, `ignoresInputErrors`).

The converter needs the frame `duration`; both executors pass a `duration`
accessor in the converter options (new optional member of
`VideoRateConverterOptions`).

### Memory

Every frame is held until EOF. Each held frame is accounted (payload bytes
plus 24 bytes for the frame pointer and its pts and duration entries, 32
scalar bytes) against the state budget: the timed executor passes
`min(maxStateBytes, maxSyncResidentBytes)`, the actors their
`maxRetainedFrameBytes`. The frame that would exceed it is refused with a
`resource-budget` `VideoFilterParseError`; `ComplexVideoFailure` keeps that
diagnostic, and nothing is published. The actors' own retained-frame lease
budget (`Actor retained frame budget exceeded`) now raises the same
`resource-budget` diagnostic instead of `execution-failed`.

Before any output opens, the timed command (`refuseBufferedInputs` in
`packages/avformat/src/actor-video/command.ts`) refuses a `reverse` whose
input frames are known exactly: when every node between the source and
`reverse` keeps the frame count (roles identity, resize, frame and retime),
the decoded frame count times the tight frame size of `reverse`'s input must
fit `maxSyncResidentBytes`, else
`reverse of <n> decoded frames (<bytes> bytes) exceeds the <limit>-byte state budget`.
Selections and rate operators upstream leave the count open, and the run-time
check applies. The new descriptor member `buffersInput(step)` marks operators
this check applies to.

## areverse

`areverse` is an audio descriptor with `clock` and `retime` (like
[asetpts](asetpts.md)): the PCM CLI path feeds Native input frames, runs a
planning pass with silent payloads before opening output, selects output time
on the actual timestamps and muxes them through `retimed-output.ts`.

- Frames are copied (`AVFILTERPAD_FLAG_NEEDS_WRITABLE`) and reversed sample
  by sample: planar formats per plane, packed formats with every channel of a
  sample moved together (`reverse_samples_planar` / `reverse_samples_packed`).
  Format set `'all'` (Native declares no formats), so the input format is kept.
- After EOF the frames leave last first. Output frame k gets
  `pts[k] - nb_samples`, where `nb_samples` accumulates
  `pts[k+1] - pts[k] - <emitted frame's samples>` while more than one frame
  remains. Contiguous input therefore stays contiguous from the first input
  pts with the frame sizes in reverse order (512, 512, 416 becomes 416, 512,
  512); gapped input keeps Native's arithmetic exactly (int64).
- Timestamps must be on the link time base 1/sample_rate (the CLI's), and
  present; otherwise the frame is refused (`AudioTimestampRefusal`).

Reservation: a planned input of `samples` samples reserves every sample once
(1024-sample buffers plus 24 state bytes per buffer) through
`pcm-filter-memory.ts`, so an input that cannot fit beside one payload buffer
fails with `resource-budget` before output. An input of unknown length (the
FLAC helper's `reservations()`) declares state no budget holds. At run time
`maxStateBytes` (the resident budget, new optional member of
`AudioFilterProcessOptions`) bounds the copies.

Refused before output: FLAC and IMA input (`flacInput` false), automatic
sample-rate conversion, non-stateless neighbours other than clock steps
(`areverse with the apad filter is not implemented`), `areverse` after an
endless `aloop`, and gapped timestamps in a muxer that may use them (the
`retimed-output.ts` messages now name the last retiming step). Output
`-ss`/`-t`/`-to`/`-frames:a` select on the reversed timestamps.

## Evidence

`tests/differential/video-reverse-loop.test.ts` (shared with `loop`) runs
2331 CLI rows on the activation and pull schedulers and every fourth row on
the producer, read-frames, queued and scheduled schedulers: testsrc rendered
by the pinned build as rawvideo gray, yuv420p and rgb24, 16x12 and 7x5, at 10,
30000/1001 and 7/3 fps with 0, 1, 2 and 9 frames; 45 chains with reverse and
loop alone and beside trim, setpts, select, fps, tpad, fade, pad and format;
thirteen time profiles (input -ss/-t/-to, output -ss/-t/-to, -frames:v, -r 25
and 7, -fps_mode cfr/vfr/passthrough); framecrc and rawvideo; -vf and
-filter_complex. Syntax spellings, 22 option errors with Native's status and
message, refusals (media backend, multi-input graphs, generic options,
quoting, expressions) and the state-budget refusals are covered too.

`tests/differential/audio-reverse-loop.test.ts` (shared with `aloop`) runs
874 rows per input on mono s16 8 kHz, stereo s16 44.1 kHz, u8, s32, f32 and
stereo f64 WAV and raw s16le sines made by the pinned build: 38 chains,
eight time profiles, framecrc, s16le, s16 WAV, md5, `-ac 1` framecrc and f32
framecrc outputs; plus gapless areverse on f32/A-law WAV, AIFF and AU.

`tests/unit/video-reverse-loop.test.ts` and
`tests/unit/audio-reverse-loop.test.ts` compare the converters and streams
with independent restatements of `f_reverse.c`.

Native is run single-threaded by default for these filters (no slice
threading); no `-filter_threads` pin is needed.
