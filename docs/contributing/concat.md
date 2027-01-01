# concat filter

`concat` joins `n` segments, each with `v` video and `a` audio streams, into `v` video and `a` audio outputs. It is adapted from pinned FFmpeg 9.0.2 `libavfilter/avf_concat.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-CONCAT`. The filter core is `packages/avfilter/src/concat.ts`. The command layer is `packages/avformat/src/complex-concat.ts`, and the multi-stream framecrc/framemd5 writer is `packages/containers/src/framehash-streams.ts`.

```sh
npm run ffmpeg -- --root ./media -- -f rawvideo -s 16x12 -i /a.yuv -i /a.wav -f rawvideo -s 16x12 -i /b.yuv -i /b.flac \
  -filter_complex '[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]' -map '[v]' -map '[a]' -c:v rawvideo -c:a pcm_s16le -bitexact /out.mkv
```

## Options

| Option | Type | Notes |
|---|---|---|
| `n` | `AV_OPT_TYPE_INT` [1, INT_MAX] = 2 | Number of segments |
| `v` | `AV_OPT_TYPE_INT` [0, INT_MAX] = 1 | Video streams per segment |
| `a` | `AV_OPT_TYPE_INT` [0, INT_MAX] = 0 | Audio streams per segment |
| `unsafe` | `AV_OPT_TYPE_BOOL` = 0 | Native skips the size/SAR error. Only runs when the segments match anyway. |

Positional values follow this order until the first `key=value`. Integer values are evaluated the way `set_string_number` evaluates them: expressions work, the `default`/`max`/`min`/`none`/`all` constants work, and the checked double is stored with `llrint`, so `n=2.5` is 2. These inputs give Native's messages and statuses:

- Out-of-range values: `Error applying option 'n' to filter 'concat': Result too large` (ERANGE, 222).
- Values that do not parse: EINVAL, 234.
- Unknown keys: `Option not found`, 8.
- Extra positional values: `No option name near '...'`, 234.
- `v=0:a=0`: `A filtergraph has zero outputs`, 178.
- `enable=`: `Timeline ('enable' option) not supported with filter 'concat'`, 176.

The generic filter options (`threads`, ...), values loaded from files and quoted values are refused with exit 1. The total of `n*(v+a)` input pads is limited to the 32 pads of the graph parser.

## Pads and configuration

Input pads are `in<seg>:v<k>` and `in<seg>:a<k>`, segment by segment with the video streams first. Output pads are `out:v<k>` then `out:a<k>`. `configureConcatVideoOutput` is `config_output`:

- Every output link has the time base `AV_TIME_BASE_Q`.
- The video output takes segment 0's size and SAR. A zero SAR adopts the first non-zero one.
- The frame rate becomes 1/0 (VFR) when any segment's rate differs field by field.
- A size or SAR mismatch fails with Native's message. That message names segment 0's pads, because upstream indexes `input_pads` with `in_no`/`out_no`: `Input link in0:v0 parameters (size 32x24, SAR 0:1) do not match the corresponding output link in0:v0 parameters (16x12, SAR 0:1)` (EINVAL).
- With `unsafe=1` and a mismatch, Native feeds frames of the wrong shape downstream. This port refuses that case.

## Timestamps

`ConcatTimeline` holds the `ConcatContext` state and works as follows:

- `frame` is `push_frame`. It rescales pts and duration to microseconds and records each input's end. For audio, the end is the last pts plus `nb_samples`. For video, it is the last pts scaled by `n/(n-1)` with `av_rescale`, so a one-frame segment ends at its own pts. It then adds `delta_ts`.
- `end` is `close_input`. The last input of a segment runs `flush_segment`:
  1. `find_next_delta_ts` adds the largest input end to `delta_ts`.
  2. Unless this was the last segment, `send_silence` pads every audio output up to the segment end. Padding comes in frames of at most `max(9600, rate/5)` samples, with `nb_samples = av_rescale_q(seg_delta - in.pts, AV_TIME_BASE_Q, 1/rate)` and pts `base_pts + av_rescale_q(sent, 1/rate, AV_TIME_BASE_Q)`.
  3. Silence is zero, or 0x80 for unsigned 8-bit samples (`av_samples_set_silence`).

Each output's frame sequence depends only on its own input frames and on `delta_ts`, which changes only at segment ends. The result is therefore the same in whatever order the current segment's inputs deliver. The unit test checks this against random interleavings.

## CLI scope

- **Graph.** A `-filter_complex`/`-lavfi` graph whose only filter is `concat` uses this path. Any other filter is refused: `Only a lone concat filter is implemented`. This includes `sendcmd`, so `process_command` (`next`) never runs.
- **Inputs.**
  - Declared rawvideo (`-f rawvideo -s -pix_fmt -framerate`). The time base is 1/framerate, pts is the frame index, duration is 1, and the link rate is the declared rate.
  - A rawvideo input whose size is not a whole number of frames keeps its whole frames. Native's rawvideo decoder refuses the short last packet (`Invalid buffer size, packet size 60 < expected frame_size 288`) and goes on; the command exits 0. This port drops the packet too and reports a `corrupt-input-packet` diagnostic. With at least one whole frame the decode error rate stays under the default `-max_error_rate` of 2/3 (`-max_error_rate` and `-xerror` are refused on this path).
  - WAV, raw PCM and FLAC, opened and decoded as on the [audio graph path](audio-filter-graph.md).
  - MP3 (Layer III with `mp3float`, fltp). The decoded pts start at 0 after `skip_samples`, as Native's do once the start time is removed.
  - Everything else is refused before any input opens: PNG, H.264 and other decoded video, and container inputs.
  - Inputs that decode no frame are refused.
- **Pad binding.** A label `[N]`, `[N:v]`, `[N:a]`, `[N:0]`, `[N:v:0]` or `[N:a:0]` names a file. Pads bind in pad order. An unlabeled pad takes the first stream of its type not yet bound by any earlier pad, labeled or not (`ist_find_unused` skips every stream whose discard flag a binding cleared). So `[0]concat` over two rawvideo inputs binds input 0, then input 1. A missing stream fails like Native: `Cannot find an unused video input stream to feed the unlabeled input pad concat.` (234).
- **Output streams.** Unlabeled graph outputs are created in the first output file, then each `-map '[label]'` in order. A labeled output that nothing maps fails like Native: `Filter 'concat' has output 0 (v) unconnected` (234). Automatic stream selection is refused: a file without `-map`, or the first file when an input type is left uncovered.
- **Negotiation.** All segments of an output must share the pixel format, or the sample format, rate and channel layout. Otherwise Native would auto-insert `scale`/`aresample`, and the command is refused. The audio encoder's format may differ: it goes through the format-only converter (fltp MP3 to `pcm_f32le` packing, or float to integer with `-cpuflags 0`, as on the audio graph path).
- **Outputs.**
  - `framecrc` and `framemd5`, with any streams.
  - Matroska with `-bitexact`, explicit `-c:v rawvideo` and a PCM `-c:a`. Tracks are V_UNCOMPRESSED with the pixel formats of the rawvideo Matroska route, and A_PCM. DefaultDuration is absent for VFR. With several streams of one type, the first of that type is the default (`set_dispositions`).
  - `rawvideo`, with exactly one video stream.
  - The registered PCM muxers (WAV, raw, ...), with exactly one audio stream.
  - AVI output is not implemented.
- **Encoder clocks.** Video uses `choose_out_timebase` and `video_sync_process`: VFR for framecrc, framemd5 and Matroska (encoder time base 1/rate, or `AV_TIME_BASE_Q` after a rate change), and CFR for rawvideo. Audio packets take `av_rescale_q(pts, AV_TIME_BASE_Q, 1/rate)` with `nb_samples` durations.
- **Interleaving.** Packets are written like `ff_interleave_packet_per_dts`: smallest dts in the stream time base first (1/1000 after `mux_fixup_ts` for Matroska), ties to the lower stream index. Multi-stream outputs whose streams run past the 10 s `max_interleave_delta` are refused, because Native then forces output in arrival order.
- **Planning pass.** One pass over every input fixes the segment deltas, the silence frames and the output sample counts before any output opens. WAV headers need those counts.
- **Refused options.** Frame and time limits, `-shortest`, `-r`/`-fps_mode`, and stream copy.

## Paths

The video filter paths (linear, graph, stream, actor and timed) and `compileAudioFilterComplex` do not run `concat`. They refuse it as an unsupported filter. `concat` is a multi-input filter with both media types, and none of those engines carries both. The filter core is exported (`parseConcatOptions`, `concatPads`, `configureConcatVideoOutput`, `ConcatTimeline`) for embedders that drive their own decoding.

## Evidence

- `tests/unit/concat.test.ts`:
  - Option parsing, statuses and refusals.
  - Pad names and graph pad types.
  - `config_output` (VFR, SAR adoption, the mismatch message).
  - `ConcatTimeline` against an independent restatement on exact rationals over 300 random configurations and delivery orders.
  - Silence chunking and misuse errors.
  - The multi-stream framehash writer against a restated Adler-32/MD5 layout.
- `tests/differential/concat.test.ts`, byte comparisons with the pinned reference (`-filter_complex_threads 1`):
  - v=1:a=1 with audio longer and shorter than video, three segments, unlabeled pads and outputs, and outputs split across files, in framecrc, framemd5, Matroska, rawvideo and WAV.
  - Two audio streams per segment, with FLAC inputs and stereo.
  - gray video with u8 audio, where silence is 0x80.
  - Float audio.
  - Different segment rates (VFR).
  - MP3-decoded audio with and without LAME padding.
  - Video-only concat, including two video streams per segment, rgb24 and gray.
  - Audio-only concat, including raw PCM input and two audio streams.
  - `llrint`/expression/boolean option forms.
  - Partly labeled graphs (`[0]concat`, `[0][1]concat=v=1:a=1`, `[2:v][3:a]concat=v=1:a=1`, ...).
  - rawvideo inputs with a short last packet, first, last and in the middle, into framecrc and rawvideo.
  - Refusals before any output, with Native's status where Native also fails.

Native evidence comes from the pinned macOS arm64 reference at test time. There is no workerd, production Cloudflare or cross-platform certification evidence.
