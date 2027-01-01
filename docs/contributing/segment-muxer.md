# Segment muxers with MPEG-TS segments

`ffmpeg -i in -c copy -f segment [options] out%03d.ts` (also `-f stream_segment` and its alias `-f ssegment`) splits a stream copy into numbered MPEG-TS files and optionally writes a segment list. The muxers are adapted from pinned FFmpeg 9.0.2 `libavformat/segment.c`, with a fresh `libavformat/mpegtsenc.c` muxer (the existing `-f mpegts` port) for every segment (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avformat/NOTICE-SEGMENT` and `packages/avformat/NOTICE-MPEGTS-MUXER`.

| File | Role |
|---|---|
| `packages/avformat/src/segment-mux.ts` | The `SegmentContext`: AVOption parsing, `seg_init` checks, filename templates, numbering and wrapping, the cut decision of `seg_write_packet`, list entries and list text |
| `packages/avformat/src/segment-output.ts` | CLI preflight, the outer `mux.c` layer (duration guess, avoid-negative shift, the outer `h264_mp4toannexb`), `ff_write_chained` into one mpegts muxer per segment, the output group |
| `packages/avformat/src/mpegts-output.ts` | The stream-copy packet plans of the MP4/MOV, MPEG-TS and MP3 input families, shared with `-f mpegts` through a `MpegTsRoute` (plan plus writer) |
| `packages/avformat/src/mpegts-mux.ts` | The mpegts muxer with its default options |

The route is taken when the output format is `segment`, `stream_segment` or `ssegment`, or when any segment muxer option other than `-strftime` (also an image2 option) appears, before any other output route. Every refusal happens before the input is opened; Native's header-time errors are raised after the input family's own checks, in Native's order.

`segment` and `stream_segment` differ only by `AVFMT_GLOBALHEADER`, which affects encoders; for stream copy their output is identical.

## Inner format and stream selection

`seg_init` picks the inner muxer with `av_guess_format(segment_format, url)`: a matching `segment_format` name scores above the extension. Only the mpegts muxer is ported, so the template must end in `.ts`, `.m2t` or `.mts` (case-insensitive), or `-segment_format mpegts` must be given. A `.m2ts` name switches `mpegts_init` to `m2ts_mode` and is refused. Automatic stream selection (`av_guess_codec`) follows the muxer guessed from the output name, not `segment_format`; names without an mpegts extension therefore need `-map` (Native selects nothing automatically for an unknown extension).

Inputs: MP4/MOV (declared `mp4`/`mov`/`m4a` or ftyp first), MPEG-TS and MP3/MP2, with the codecs and refusals of the `-f mpegts` stream copy path (H.264, AAC, MPEG audio; `-c copy` only; MP4 titles are refused because they name the MPEG-TS service).

## Supported options

All are output options, parsed like `libavutil/opt.c` and applied in `av_dict_set` order (a repeated key takes the last entry's slot, `+`/`-` flag values are appended); the first error wins and is reported as Native does, followed by `Could not write header (incorrect codec parameters ?): Invalid argument` (234) or `Result too large` (222).

| Option | Native type | Notes |
|---|---|---|
| `-segment_time` | duration, default 2 s | cut at `reference first pts + segment_time * (segment count + 1)` |
| `-segment_times` | string | comma-separated `av_parse_time` points, non-decreasing (`parse_times` messages); negative points are refused |
| `-segment_frames` | string | comma-separated reference frame numbers (`parse_frames` messages) |
| `-segment_time_delta`, `-min_seg_duration` | duration | as in `seg_write_packet`; `min_seg_duration` is 0 with times/frames |
| `-segment_list` | string | absolute VFS path; the list type comes from its extension (`csv`, `ext`, `m3u8`, `ffcat`/`ffconcat`, otherwise flat) |
| `-segment_list_type` | int: `flat`, `csv`, `ext`, `ffconcat`, `m3u8`, `hls` | constants or `av_expr` expressions, range -1..4 |
| `-segment_list_size` | int | 0 keeps every entry (incremental list); otherwise a window rewritten at every segment end; m3u8 lists are always rewritten |
| `-segment_list_flags` | flags: `cache`, `live` | `cache` selects `EXT-X-ALLOW-CACHE:YES`; `live` changes nothing in 9.0.2 |
| `-segment_list_entry_prefix` | string | prepended to each entry; CSV quoting (`print_csv_escaped_str`) and ffconcat escaping (`av_escape` backslash mode with whitespace) apply to the whole entry |
| `-segment_wrap`, `-segment_start_number`, `-segment_wrap_number` | int | numbering of `segment_start`/`set_segment_filename`; the first list entry keeps index 0 (`cur_entry` starts zeroed) |
| `-reference_stream` | string | `auto` (first video, else audio, ...), an index, or `v`/`V`/`a`/`s`/`d`/`t` with an optional `:N` |
| `-reset_timestamps` | bool | subtracts the segment start; the inner muxer is then driven through `av_interleaved_write_frame` |
| `-break_non_keyframes`, `-write_empty_segments` | bool | as in `seg_write_packet` (empty segments are 0-byte files) |
| `-strftime`, `-segment_atclocktime`, `-increment_tc`, `-individual_header_trailer`, `-write_header_trailer` | bool | parsed; the non-default values are refused |
| `-segment_clocktime_offset`, `-segment_clocktime_wrap_duration` | duration | parsed and range-checked; they only act with `segment_atclocktime` |
| `-segment_format` | string | `mpegts` only |
| `-segment_header_filename`, `-segment_format_options`, `-initial_offset` (non-zero) | | refused |

The template takes one `%d`/`%0Nd` field (`ff_bprint_get_frame_filename`: `%%` is a literal percent; no field, a second field or another conversion is Native's "Invalid segment filename template" error, 234). The segment muxers are `AVFMT_NOFILE`, so fftools never prompts: existing files are replaced with or without `-y`.

## Muxing

Packets come from the input family's plan (`of_streamcopy`, `mux_fixup_ts`, `ff_interleave_packet_per_dts`) in 1/90000, the time base `seg_init` copies from the inner mpegts stream. The outer `mux.c` layer then applies `guess_pkt_duration` (video: `avg_frame_rate`; audio: the frame duration) and the make-non-negative shift of the first packet. `seg_check_bitstream` runs the inner mpegts `check_bitstream` once per stream and moves `h264_mp4toannexb` to the outer stream, so one filter instance serves every segment while each inner stream keeps the original avcC extradata.

`seg_write_packet` decides the cuts on the reference stream (keyframes unless `break_non_keyframes`), with list entry times as doubles `(double)pts * av_q2d(tb)` and end times from `pts + duration`. Each segment is a fresh mpegts muxer (`avformat_write_header` per segment: continuity counters, PCR and SI timing restart; `resend_headers` has no effect on a fresh context because every packet has a DTS). With `reset_timestamps`, `ff_write_chained` interleaves: packets still queued in the inner interleaver at the segment end are written after `segment_end`'s `av_write_frame(oc, NULL)` flush, and the inner `handle_avoid_negative_ts` shifts the segment by the lowest queued DTS (B-frames make the first video DTS negative after the reset).

Lists follow `segment_end`: the incremental list (no size, not m3u8) is opened at `seg_init` and appended; the windowed and m3u8 lists are rewritten with the m3u8 header (`EXT-X-MEDIA-SEQUENCE` of the first entry, `EXT-X-TARGETDURATION` as `ceil` of the longest entry) and `#EXT-X-ENDLIST` at the trailer. Times use `printf("%f")` (exact binary value, halves to even).

All segments and the list are published as one output group when the job succeeds. Native writes them as it goes; only the final state is reproduced. With `segment_wrap`, only the last segment of each reused name is written. When `seg_init` fails after opening an incremental list (reference stream, inner muxer errors), Native leaves the empty list behind; Edge publishes nothing.

## Evidence

Tests compare with the reference binary at test time (macOS arm64, pinned reference):

- `tests/differential/segment-mux.test.ts`: 198 fixture jobs (33 option sets on six H.264/AAC fixtures: every list type, windows, wrapping, numbering, prefixes with CSV/ffconcat escaping, times, frames, empty segments, deltas, reference streams, reset timestamps with B-frames, `.TS`/`.m2t`/`.mts` names) with 183 byte-exact results and 15 Native failures matched; 72 H.264 corpus jobs; 96 MPEG-TS and MP3/MP2 input jobs; error parity for option parsing, ranges, flags, times/frames, templates and reference streams; refusals before any open; overwrite semantics, wrapped names and a write failure that publishes nothing.
- `tests/differential/segment-mux-corpus.test.ts`: all 2596 MP4 behaviour corpus inputs with two option sets (2030/2039 byte-exact segment sets and lists, 453/444 Native failures matched by status, 113 MPEG-4 Part 2 refusals).
- `tests/integration/segment-mux-cli.test.ts` (Node launcher, stale files replaced) and `tests/workers/segment-mux.test.ts` (Miniflare R2, including a write failure that publishes nothing).
- `tests/unit/segment-mux.test.ts`: naive restatements of the template expansion, CSV/ffconcat escaping, the time-based cut rule and list times, plus the option parser, `seg_init` checks, numbering/wrapping/windows, the inner interleaver and the pre-I/O refusals.
