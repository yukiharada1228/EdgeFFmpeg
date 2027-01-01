# Raw HEVC Annex B demuxer and muxer (`-f hevc`, `.hevc`/`.h265`/`.265`) and HEVC stream copy

A port of the pinned FFmpeg 9.0.2 raw `hevc` demuxer (`libavformat/hevcdec.c` over `rawdec.c`) with the hevc parser, the raw `hevc` muxer (`libavformat/rawenc.c` `ff_hevc_muxer`) with the auto-inserted `hevc_mp4toannexb` filter, and HEVC stream copy between raw HEVC, MP4, Matroska and MPEG-TS. The commit is `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. There is no HEVC decoder: `codec.hevc` is copy-only. Outputs are byte-identical to the pinned reference on the scoped subset below. Provenance is in `packages/avformat/NOTICE-HEVC-RAW-DEMUXER`, `packages/avformat/NOTICE-HEVC-RAW-MUXER`, `packages/avcodec/NOTICE-HEVC-PARSER` and `packages/avcodec/NOTICE-HEVC-MP4TOANNEXB`.

## Modules

| File | Role |
|---|---|
| `packages/avcodec/src/hevc/ps.ts` | VPS, SPS (with VUI, HRD, scaling lists, short-term RPS and the SPS extensions) and PPS parsing with `ps.c`'s failure conditions and repeated-set rules. |
| `packages/avcodec/src/hevc/parser.ts` | `ff_h2645_packet_split` for HEVC, `parse_nal_units`/`hevc_parse_slice_header`, `extract_extradata` for HEVC, and the SEI payload scan. |
| `packages/avcodec/src/h2645/bits.ts` | The checked bit reader and RBSP/NAL helpers, shared with the H.264 parser key-frame port. |
| `packages/avcodec/src/bsf/hevc-mp4toannexb.ts` | `hevc_mp4toannexb` and `hevc_check_bitstream`. |
| `packages/avformat/src/hevc-raw-input.ts` | `hevc_probe`, the probe sizes, `hevc_find_frame_end` over `ff_combine_frame` (with `state64`), `parse_packet`, `compute_pkt_fields` and `avformat_find_stream_info`. |
| `packages/avformat/src/hevc-raw-input-cli.ts` | The command route for raw HEVC input: input options, `ist_dts_update`, `of_streamcopy`, `mux_fixup_ts`, and the framecrc/framemd5, mp4, matroska, mpegts and hevc outputs. |
| `packages/avformat/src/hevc-hvcc.ts` | `ff_isom_write_hvcc` for Annex B extradata. |
| `packages/avformat/src/hevc-raw-output.ts` | The raw hevc muxer: output format test, option preflight, encoder selection and `init_muxer` checks, the writer with the auto-inserted filter. |
| `packages/avformat/src/hevc-raw-mp4.ts`, `hevc-raw-matroska.ts` | MP4 (`hvc1`/`hev1`) and Matroska (`V_MPEGH/ISO/HEVC`) input into the raw hevc muxer. |
| `packages/avformat/src/ffprobe/hevc.ts` | ffprobe stream, format and packet sections. |

Routing (`packages/avformat/src/index.ts`):
- Raw HEVC input is `-f hevc`, or one undeclared input whose name ends in `.hevc`, `.h265` or `.265` (case-insensitive) when `hevc_probe` claims it. The claim fails if the MP4 `ftyp` probe matches, if `mpegts_probe` scores higher, or if `h264_probe` scores at least as high (the h264 demuxer is registered first, so it wins a tie).
- ffprobe probes undeclared inputs with `hevc_probe` right after `h264_probe`.
- The raw hevc muxer is `-f hevc`, or no `-f` and a `.hevc`, `.h265` or `.265` output.

## Demuxer

- `hevc_probe` is ported as written: the forbidden and reserved bits, then VPS, SPS, PPS and IRAP start codes. It returns 0 or `AVPROBE_SCORE_EXTENSION + 1` (51). A forced `-f hevc` has `probe_score=0`.
- The demuxer exposes one video stream with time base 1/1200000. `avg_frame_rate` comes from `-framerate` (`av_parse_video_rate`, default 25). Values that `av_opt_set` rejects fail with Native's message and status 234.
- Packets are the access units `hevc_find_frame_end` delimits. Its 64-bit state is also updated by `ff_combine_frame`'s overread, and starts at zero. `pos` is the parser's `frame_offset`, and `pts`/`dts` stay unset.
- The key flag is set when the first slice of the access unit is an IRAP picture. A parsed B slice raises `has_b_frames` to 1 (`compute_pkt_fields`).
- Durations come from `compute_frame_duration` with one tick per frame, because HEVC has no `AV_CODEC_PROP_FIELDS`:
  - with VPS timing (or VUI timing when the VPS has none), one frame of that rate;
  - otherwise `avg_frame_rate` while `find_stream_info` runs, and `r_frame_rate` (1200000/1) afterwards. In that case the 51 analysed packets keep the `-framerate` duration and every later packet lasts one tick.
- `find_stream_info` stops on the same conditions as the raw H.264 demuxer: HEVC is in `tb_unreliable`, and `max_ts_probe` is 50. The decoder it runs writes these values when the first picture with a valid PPS activates its SPS (`export_stream_params`):
  - the cropped size;
  - `has_b_frames` = `sps_max_num_reorder_pics` of the highest sub-layer, which replaces any value an earlier B slice set;
  - profile and level;
  - the frame rate;
  - colour range `tv`/`pc`;
  - chroma location: `left` without VUI chroma location info, top field + 1 when signalled, unspecified outside 4:2:0.
- The parser shares that codec context and writes profile and level again on every slice header whose PPS resolves (`hevc_parse_slice_header`). codecpar therefore keeps the values of the last slice parsed in the analysis window, not those of the first picture, when the SPS changes inside the window (for example two concatenated streams). The 1024-byte raw read that ends the window is parsed in full.
- The extradata is `extract_extradata`'s VPS, SPS and PPS, each with a 4-byte start code. A raw NAL keeps the zero byte that precedes the next 4-byte start code.
- ffprobe:
  - `coded_width`/`coded_height` are the SPS size, because the decoder ffprobe opens with the extradata exports it.
  - Other fields: `bits_per_raw_sample=N/A`, `view_ids_available` and `view_pos_available` empty, and no `mime_codec_string`, which needs an `hvc1` tag.
  - Supported pixel formats: 8/9/10/12-bit gray, 4:2:0, 4:2:2 and 4:4:4, and `yuvj420p` for full-range 8-bit 4:2:0.

## Stream copy outputs of raw HEVC

- The CLI timestamps (`ist_dts_update` with the `-video_delay/avg_frame_rate` origin, `of_streamcopy` from the first key packet, `mux_fixup_ts`, pts = dts only without a video delay) are those of the raw H.264 route.
- framecrc/framemd5: time base 1/1200000, the Annex B extradata line, and the SPS SAR.
- mp4:
  - The sample entry is `hev1`, the first MP4 tag for HEVC. `hvcC` is written by `ff_isom_write_hvcc` without array completeness.
  - Samples are converted by `ff_nal_parse_units` with the in-band parameter sets kept (`filter_ps` is 0 for `hev1`).
  - Also written: `pasp` and `btrt`, the edit list of a negative first dts, and the tkhd width scaled by the stream sample aspect ratio (`mov_write_tkhd_tag` outside MOV mode).
- matroska (`-bitexact` or `-fflags +bitexact` required):
  - Codec ID `V_MPEGH/ISO/HEVC`, with the `hvcC` CodecPrivate.
  - Blocks are `mkv_reformat_h2645`.
  - `DefaultDuration` comes from `avg_frame_rate`.
  - The Colour element has Range and the chroma siting of the decoder's chroma location. There is no FlagInterlaced, because the field order is unknown.
  - With a video delay Native fails with `Can't write packet with unknown timestamp` (status 234).
- mpegts:
  - Stream type 0x24 with the `HEVC` registration descriptor.
  - `check_h26x_startcode` is applied.
  - The HEVC access unit delimiter (`00 00 00 01 46 01 50`) goes before each packet that does not start with one. The extradata follows it for key IRAP packets without a VPS.
  - With a video delay Native fails with `first pts and dts value must be set` (status 183).
- hevc: the packets from the first key packet, unchanged, because they start with a start code, so no filter is inserted.

## Raw hevc muxer from MP4 and Matroska

- `mov.c` and `matroskadec.c` set no parser for HEVC. So the key flag is the `stss` sync flag (every sample when there is no `stss`) or the Matroska block keyframe flag, and `of_streamcopy` starts at the first key packet.
- The extradata is the `hvcC` record.
- `hevc_check_bitstream` decides on the first packet, gated by `AVFMT_FLAG_AUTO_BSF` and the `-fflags` syntax shared with the h264 muxer. A first sample whose 4-byte size is 256 to 511 reads as `00 00 01`, so Native (and the port) writes the length-prefixed samples unchanged.
- `hevc_mp4toannexb`:
  - it prepends the Annex B `hvcC` arrays (VPS/SPS/PPS/SEI) before the first IRAP or parameter-set NAL of a packet;
  - parameter sets only count when an IRAP follows them in the same packet;
  - NAL sizes below 2 or past the packet fail with status 183.
- The encoder-selection and `init_muxer` messages match Native:
  - `Unknown encoder 'libx265'` (status 8; the reference has no HEVC encoder);
  - `Automatic encoder selection failed Default encoder for format hevc (codec hevc) ...` (status 8);
  - `Output file does not contain any stream` (status 234);
  - `hevc muxer supports only codec hevc for type video` (status 234).
- `-f mov`, `-f mp4`, `-f m4a`, `-f 3gp`, `-f 3g2` and `-f mj2` all name the one mov demuxer. ffprobe reports `format_name=mov,mp4,m4a,3gp,3g2,mj2` for each, and MP4 stream copy accepts `-f mj2` as well.

## Refused before any output

- Decoding: any output that needs decoded frames, including the default framecrc/framemd5 rawvideo encoding and filter graphs. The pinned reference has the HEVC decoder and completes these commands with status 0; this port has none, so they fail with `unsupported-command` (exit 1) and `HEVC decoding is not implemented: raw HEVC input supports stream copy (-c copy) only`. The differential suite checks that Native succeeds on each refused shape, so the refusal is not mistaken for a Native behaviour.
- Parameter-set and SEI shapes this port does not model:
  - VUI colour descriptions;
  - VUI `frame_field_info_present_flag` (picture timing SEI picture structures);
  - a VUI default display window (the parser and the decoder crop differently);
  - the VUI alternate-syntax retry;
  - VPS extensions (multi-layer streams);
  - PPS multilayer/3D/SCC extensions;
  - SEI payload types other than buffering period, picture timing, user data unregistered, recovery point, active parameter sets and decoded picture hash. The others can change exported stream parameters or side data.
- MP4 HEVC tracks:
  - tracks with a `sync` sample group (open-GOP CRA keyframes), an empty `stss` (parsed keyframes), zero-size samples, or `lhvC`/Dolby Vision configuration boxes;
  - other sample entries (`dvh1`, `dvhe`).
- Matroska HEVC input with more than one video track, and empty blocks.
- The input `-r`, seeking and time options, encoding to mp4/matroska/mpegts, WebM and other outputs, and muxer options.
- `hevc_mp4toannexb` in MPEG-TS output.
- MP4 input to MP4/Matroska/MPEG-TS copies of HEVC (the existing MOV-family copy routes accept `avc1` only), and MPEG-TS HEVC input to the hevc muxer.

## Evidence

All results are against the pinned macOS arm64 reference (`.build/reference`, ffmpeg sha256 prefix `1b86106f46cf`).

Fixtures are in `tests/fixtures/hevc` and are regenerated with `node tests/fixtures/hevc/generate.mjs`. There are 18 raw streams:
- libx265 from lavfi test patterns;
- Main, Main 10 with cropping, 4:2:2 10-bit, 4:4:4 8/12-bit and gray;
- B pyramids, open GOP, AUD with repeated headers and MD5 SEI, full range with SAR 4:3 and chroma location, HRD, multiple slices, intra-only, temporal layers;
- streams with and without VUI timing, and beyond `max_ts_probe`;
- a 320x240 stream at level 2 (level_idc 60), so concatenations change the level as well as the profile.

The MP4/Matroska fixtures are libx265 `hev1`/`hvc1`/open-GOP MP4, Matroska with and without B frames, and the reference's own `hev1` MP4 and Matroska copies.

- `tests/differential/hevc-raw-demuxer.test.ts` (264 comparisons):
  - ffprobe `-show_streams/-show_format/-show_packets` in the default and json writers with `-framerate` and `-f hevc` (90 outputs);
  - ffprobe on 10 concatenations whose SPS changes profile or level inside or past the analysis window (20 outputs);
  - stream copy to framecrc, framemd5, hevc and mp4 (default and bitexact) for every stream;
  - matroska and mpegts for the streams without a video delay, and Native's status-234/183 failures for the delayed ones;
  - `-framerate` forms, `-frames`, maps, the `.h265`/`.265` spellings and `-fflags`;
  - Native refusals (invalid framerate, no stream, unmatched map, unknown and default encoders);
  - six decoding shapes (default framecrc, rawvideo framemd5, `-vf`, `-filter_complex`, mp4 with a filter or the default encoder) that Native completes with status 0 and Edge refuses with exit 1 and no output;
  - the Node ffmpeg and ffprobe launchers.
- `tests/differential/hevc-raw-mux.test.ts` (119 comparisons):
  - every MP4 fixture, plus the reference's `hev1` MP4 of every raw stream, to hevc, probed and declared `-f mp4`, `-f mov` and `-f mj2`;
  - every Matroska fixture and reference Matroska copy to hevc;
  - `-frames`, `-fflags -autobsf`/`bitexact`, refusals, the Node launcher;
  - ffprobe `-f mp4/mj2/m4a/3gp/3g2/mov` on an MP4;
  - the `hevc_mp4toannexb` output extradata (par_out) against Native's `-bsf:v hevc_mp4toannexb -f framemd5` extradata line, for every MP4 `hvcC` and for Annex B extradata the filter passes through.
- `tests/unit/hevc-raw.test.ts`:
  - `hevc_probe` against a naive restatement over truncated and corrupted fixtures;
  - access units, positions and key flags against a naive restatement of `hevc_find_frame_end` on every fixture;
  - the decoder-exported stream parameters and the `max_ts_probe` duration switch;
  - `ff_isom_write_hvcc` against the `hvcC` the reference wrote into its MP4 and Matroska files;
  - `hevc_mp4toannexb` against a naive restatement on 3000 generated streams (length sizes 1 to 4, SEI arrays, invalid types and sizes);
  - `ist_dts_update`;
  - routing on an in-memory filesystem, including the decoder refusal, muxer failures and MP4 keyframe refusals, all with no output opened.
