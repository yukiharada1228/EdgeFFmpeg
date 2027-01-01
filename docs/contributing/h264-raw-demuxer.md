# Raw H.264 Annex B demuxer (`-f h264`, `.h264`/`.264`/`.h26l`/`.avc` input)

A port of the pinned FFmpeg 9.0.2 raw `h264` demuxer (`libavformat/h264dec.c` over `rawdec.c`, commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) with the generic `demux.c` layer for a stream without timestamps, and the ffmpeg CLI and muxer behaviour that follows from it. Outputs are byte-identical to the pinned reference on the scoped subset below. Provenance is in `packages/avformat/NOTICE-H264-RAW-DEMUXER`; the H.264 parser is the MPEG-TS port (`NOTICE-MPEGTS`).

## Modules

| File | Role |
|---|---|
| `packages/avformat/src/h264-raw-input.ts` | `h264_probe`, the `av_probe_input_buffer2` probe sizes, `H264RawInput`: 1024-byte reads (`raw_packet_size`) through the `h264_parser.c` port (`H264Parser`/`ParserState` in `mpegts-input-parse.ts`), `parse_packet` with `AVSTREAM_PARSE_FULL_RAW`, `compute_pkt_fields` and `avformat_find_stream_info`. |
| `packages/avformat/src/h264-raw-input-cli.ts` | The command route: input options, `ist_dts_update`, `of_streamcopy`, `mux_fixup_ts`, the decoded-frame clock, and the framecrc/framemd5, mp4, matroska, mpegts and h264 outputs. |
| `packages/avformat/src/avc-annexb.ts` | `nal.c` `nal_parse_units` (Annex B to 4-byte NAL lengths) and `avc.c` `ff_isom_write_avcc`, as `movenc.c` and `matroskaenc.c` apply them to Annex B H.264. |
| `packages/avformat/src/ffprobe/h264.ts` | ffprobe stream, format and packet sections. |

Routing (`packages/avformat/src/index.ts`): `-f h264` on the only input; or one undeclared input whose name ends in `.h264`, `.264`, `.h26l` or `.avc` (case-insensitive, as `av_match_ext`), when `h264_probe` claims it and neither the MP4 `ftyp` probe nor a higher `mpegts_probe` score does. Undeclared inputs with other names are not content-probed for H.264 and continue to the other routes; use `-f h264` for them. Commands with filter graphs (`-vf`, `-filter`, `-af`, `-filter_complex`, `-lavfi`) are left to the filter backends, which refuse H.264 input by name. ffprobe probes undeclared inputs with `h264_probe` after the formats it already attributes.

## Demuxer

- `h264_probe` is literal (the `ref_zero` table, forbidden bit, `reserved_zero_2bits`, SPS/PPS/slice id bookkeeping, `get_ue_golomb_long` over the zero probe padding). It returns 0 or `AVPROBE_SCORE_EXTENSION + 1` (51); the `.h264` extension match adds nothing to a nonzero score. A forced `-f h264` has `probe_score=0`.
- One video stream, time base 1/1200000, `avg_frame_rate` from `-framerate` (`av_parse_video_rate`, default 25; values `av_opt_set` rejects fail with Native's message and status 234 before any output).
- Packets are the parser's access units. `pos` is the parser's `frame_offset` (exact byte offsets, independent of the 1024-byte reads). `pts` and `dts` stay `AV_NOPTS_VALUE`: H.264 is not `onein_oneout`, so `compute_pkt_fields` interpolates nothing. A B picture raises `has_b_frames` to 1.
- Durations (`compute_frame_duration`, `AV_ROUND_DOWN` into 1/1200000): two fields of the SPS frame rate with the parser's `repeat_pict` when the SPS has timing info; otherwise `avg_frame_rate` while `find_stream_info` runs, and `r_frame_rate` (1200000/1 for such streams) afterwards, so every packet after the analysed ones lasts one tick.
- `find_stream_info` stops once the codec parameters are known, 20 frames of `codec_info_duration_fields/2` are counted, extradata is extracted and `max_ts_probe` (50) packets are read (`first_dts` never leaves `AV_NOPTS_VALUE`), or when `max_analyze_duration` (5 s of `nb_frames/avg_frame_rate`), `probesize` or the end of the input is reached. `has_b_frames` is the larger of the parser's B-picture rule and the SPS `max_num_reorder_frames` the decoder applies on the first slice. `r_frame_rate` is twice the SPS frame rate when the time base can express it, else 1200000/1.

## CLI timestamps and outputs

- `ist_dts_update`: the first `dts_est` is `-video_delay * AV_TIME_BASE / av_q2d(avg_frame_rate)` (C double arithmetic truncated to int64), then each packet adds its duration in AV_TIME_BASE units. `of_streamcopy` drops leading non-key packets and gives each packet `dts = av_rescale_q(dts_est, AV_TIME_BASE_Q, 1/1200000)`; `pts` stays unset.
- `mux_fixup_ts` rescales to the output stream time base and raises a non-increasing dts to `last + 1` (`last` for `AVFMT_TS_NONSTRICT` muxers). `compute_muxer_pkt_fields` sets `pts = dts` only when `video_delay` is 0; `guess_pkt_duration` replaces a duration that rescales to 0 by one `avg_frame_rate` frame.
- framecrc/framemd5 copy: time base 1/1200000, the Annex B extradata line, `pts` printed as `-9223372036854775808` with a video delay.
- mp4: the MOV-family writer in `MODE_MP4`, track timescale 1200000, `avcC` from `ff_isom_write_avcc`, samples converted by `nal_parse_units`, `pts = dts` (movenc's "pts has no value" fallback with a delay), the edit list of a negative first dts, `btrt`, and the `©too` encoder tag unless `-bitexact`.
- matroska (`-bitexact` or `-fflags +bitexact` required, as everywhere in this port): CodecPrivate from `ff_isom_write_avcc`, `mkv_reformat_h2645` blocks, `DefaultDuration` from `avg_frame_rate`, colour and chroma siting from the SPS. With a video delay Native fails with `Can't write packet with unknown timestamp` (status 234).
- mpegts: the existing muxer with the 1/90000 clock. With a video delay Native fails with `first pts and dts value must be set` (status 183).
- h264: the raw muxer writes the packets from the first keyframe unchanged (no `h264_mp4toannexb`, since the packets are Annex B).
- framemd5/framecrc decode (OpenH264 module, the existing decoder subset): packet timestamps are dropped (`DECODER_FLAG_TS_UNRELIABLE`); each frame's pts is the previous pts plus the previous `video_duration_estimate`, which prefers two fields of the decoder frame rate, then the last pts step, then the frame's packet duration. The encoder time base is `av_guess_frame_rate`.

The Native failures above are reproduced as exit statuses and diagnostics before any output opens; Native leaves a partial Matroska header or an empty MPEG-TS file.

## Refused before any output

Streams without VUI `bitstream_restriction` (Native's `has_b_frames` then comes from the decoder's reorder heuristic), interlaced or data-partitioned streams, HRD or `pic_struct` VUI (picture timing SEI timestamps), x264 builds before 44, FMO, a stream with no decodable slice after an SPS and PPS, colour descriptions in mp4 output (`colr`), the input `-r`, seeking and time options, encoding to mp4/matroska/mpegts, WebM and other outputs, muxer options, and multiple inputs or outputs. Decoding needs the configured H.264 module and stays within its profile subset (8-bit 4:2:0); the decoder's own refusals apply. A `.mp4` output whose track would end before time zero (a large `-framerate 1` delay origin) is refused by the MOV-family writer.

## Evidence

Pinned macOS arm64 reference (`.build/reference`, ffmpeg sha256 prefix `1b86106f46cf`):

- `tests/differential/h264-raw-demuxer.test.ts`: 92 inputs (the 64 non-HD corpus streams with a bitstream restriction, two looped streams beyond `max_ts_probe`, and the 26 frozen MP4 inputs written to `.h264` by the port's own h264 muxer, including the two HD streams). ffprobe `-show_streams/-show_format/-show_packets` in the default and json writers with and without `-framerate` and `-f h264` (460 outputs); decode to framemd5 and framecrc (184); copy to framecrc, framemd5, mp4 (default and bitexact) and h264 (460); matroska and mpegts for the streams without a video delay (36); the matroska/mpegts failure statuses for 12 delayed streams; eight `-framerate` forms on four streams (copy and decode) and three invalid values; attribution of an MPEG-TS file and of MPEG-2/MPEG-4/H.263 elementary streams named `.h264`; the Node ffmpeg and ffprobe launchers. 1243 comparisons in total.
- `tests/unit/h264-raw-demuxer.test.ts`: `h264_probe` against a naive restatement over truncated and corrupted corpus buffers; `nal_parse_units` and `ff_isom_write_avcc` against naive restatements on every corpus packet and extradata; access units against the corpus's independently recorded decode-order packets (positions, key flags, durations); the `max_ts_probe` duration switch, `-framerate` analysis limits and refusals; `ist_dts_update` and the decoded-frame clock against closed-form restatements; `-framerate` parsing; routing (including filter graphs left to the filter backends), the muxer failure statuses and refusals on an in-memory filesystem with no output opened.
