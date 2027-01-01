# Raw H.264 muxer (`-f h264`, `.h264`/`.264`) and `h264_mp4toannexb`

A port of the pinned FFmpeg 9.0.2 raw `h264` muxer (`libavformat/rawenc.c` `ff_h264_muxer`, commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for stream copy, with the `h264_mp4toannexb` bitstream filter (`libavcodec/bsf/h264_mp4toannexb.c`) that the muxer inserts through `check_bitstream` when the input is AVCC. Output files are byte-identical to the pinned reference. Provenance is in `packages/avcodec/NOTICE-H264-MP4TOANNEXB`, `packages/avcodec/NOTICE-H264-PARSER-KEY-FRAME` and `packages/avformat/NOTICE-H264-RAW-MUXER`.

## Modules

- `packages/avcodec/src/bsf/h264-mp4toannexb.ts`: the bitstream filter as a reusable class (`H264Mp4ToAnnexB`), plus `h264NeedsMp4ToAnnexB` (`h264_check_bitstream`). It does no I/O and knows nothing about the muxer, so a later MPEG-TS muxer can reuse it.
- `packages/avcodec/src/h264/parser-key-frame.ts`: the h264 parser's `key_frame` (`H264ParserKeyFrames`), which `demux.c` `parse_packet` turns into `AV_PKT_FLAG_KEY` for demuxers that set `AVSTREAM_PARSE_HEADERS`. It does no I/O.
- `packages/avformat/src/h264-raw-output.ts`: the muxer. It holds the output format test, the option preflight, the encoder-selection and `init_muxer` stream checks, the `-fflags` flag parser, and the packet writer with the auto-inserted filter.
- The routes call one writer:
  - `h264-raw-mp4.ts` for MP4/MOV input, declared `-f mp4|mov|m4a` or an undeclared input whose first box is `ftyp`;
  - `executeMatroskaH264Raw` in `matroska-input.ts`;
  - `executeH264Raw` in `mpegts-input-cli.ts`.

## Routes

| Input | Extradata the filter sees | Packets |
|---|---|---|
| MP4/MOV `avc1`/`avc3` | the `avcC` record (`mov_read_glbl`) | every non-empty sample of the selected track in demux order, from the first keyframe (`of_streamcopy`). The keyframe is the h264 parser's, not the `stss` sync sample (see below). Samples that an edit list flags as discarded are still written, as Native does |
| Matroska `V_MPEG4/ISO/AVC` | the `avcC` CodecPrivate | the framecrc copy route's clock (`matroskaCopyClock`): first keyframe, frame limit, header-stripping prefix restored |
| MPEG-TS H.264 | the Annex B parameter sets `extract_extradata` found (or none) | the parsed access units from the first keyframe |

The output format is `-f h264`, or no `-f` and a name ending in `.h264` or `.264`, compared case-insensitively as `av_match_ext` does. Only one stream is ever written. `map_auto_audio` only runs when the muxer has a default audio codec, and `h264` has none. So without `-map`, only the best video stream is selected, and audio needs an explicit `-map`, which the muxer then rejects.

## Keyframes of MP4/MOV input

`mov.c` sets `AVSTREAM_PARSE_HEADERS` for H.264, so `demux.c` `parse_packet` runs every sample through the h264 parser with `PARSER_FLAG_COMPLETE_FRAMES`. The packet flag `of_streamcopy` tests is the parser's `key_frame`; the `stss` sync flag is discarded. Zero-size samples never leave `parse_packet`. The port runs the parser over the samples up to the first keyframe before the output opens:

- Parser init: `ff_h264_decode_extradata` on the `avcC` record.
  - A record starting with `1` is AVCC. If it is shorter than 7 bytes, or an SPS/PPS entry runs past its end, the walk stops before `nal_length_size` is set. The length size then stays 0, every packet parses to no NAL unit, no packet is a keyframe, and Native writes an empty file with status 0.
  - A `lengthSizeMinusOne` that does not match the samples has the same effect, because the NAL walk breaks on the first bad size.
  - Each entry is decoded as `decode_extradata_ps_mp4` does: an SPS is retried with the complete NAL and then with `ignore_truncation`; a failing entry is retried once with emulation prevention bytes inserted.
  - Any other first byte, or an empty record, makes the parser read the samples as Annex B, so a 4-byte NAL size of 256 to 511 reads as a start code followed by its low byte.
- `parse_nal_units` up to the first slice, with the reference's NAL walk (`get_nalsize`, `find_start_code`, `ff_h2645_extract_rbsp` and the 60/1000-byte slice limits) and its checked bit reader, including the zero padding and the Exp-Golomb table values of over-long codes.
  - An IDR slice is a keyframe.
  - A recovery point SEI earlier in the packet (with `recovery_frame_cnt` below 2^16) makes the first slice a keyframe.
  - Otherwise an I slice is a keyframe when its PPS exists, the SPS that PPS was decoded against has `max_num_ref_frames` at most 1, and `num_ref_idx_l0_default_active` is at most 1.
  - SPS and PPS units update the parser's sets with the reference's failure conditions (a failing set is not stored). A PPS keeps the SPS it was decoded against (`remove_sps` does not drop PPSs). Inside `parse_nal_units`, `nal.size_bits` is 0, so the PPS fields after `redundant_pic_cnt_present_flag` are never read.
- Refused before any output (the outcome depends on decoders this port does not model): parameter sets in Annex B extradata, an `avcC` entry containing a start code, and a recovery point SEI that follows, in the same NAL, an SEI message type whose decoder can fail (T.35 user data, film grain, frame packing, display orientation, green metadata, mastering display, content light level, alternative transfer, ambient viewing environment).

## What is ported

- `h264_check_bitstream` runs on the first packet that reaches the muxer. If the packet is at least five bytes and starts with neither `00 00 00 01` nor `00 00 01`, the filter is added. The decision is taken once (`bitstream_checked`). A short or Annex B first packet means no filter for the rest of the stream.
- `AVFMT_FLAG_AUTO_BSF`: the output `-fflags` value is applied with `av_opt_set` flag syntax.
  - An unsigned token replaces the whole value, so `-fflags bitexact` drops the default `autobsf` and Native writes the AVCC packets unchanged. `+token` sets a flag and `-token` clears it.
  - Only `bitexact` and `autobsf` are accepted. Any other flag, or an empty value, is refused.
- Filter init: empty extradata, or extradata starting with a 3- or 4-byte start code, means "the input looks like it is Annex B already". The filter then never converts, which is the MPEG-TS case.
  - Otherwise, `h264_extradata_to_annexb` walks the record. The SPS check reserves one more byte for the PPS count.
  - Reads past the end see the zero padding.
  - The missing-SPS/PPS warnings are reported as diagnostics.
- `filter_ps`: in-band SPS and PPS replace the saved sets before the packet is rewritten. Several in one packet are concatenated.
  - These updates happen as the walk goes, so sets saved before a broken NAL size persist.
  - The IDR state only commits when the packet succeeds.
- Packet rewrite:
  - The saved SPS/PPS go before the first IDR slice of an IDR picture that carries none. Only the PPS goes in when only an SPS was seen.
  - A PPS without an SPS gets the saved SPS, and a buffering-period SEI without either gets both.
  - `first_mb_in_slice == 0` (the top bit of the byte after the NAL header) marks a new IDR picture after an IDR. A non-IDR slice resets the state.
  - Start codes: parameter sets, whether saved or in-band, get 4 bytes. So does the first unit of a packet. Every other unit gets 3.
  - `AV_PKT_DATA_NEW_EXTRADATA` and `flush` are part of the class API. No current route produces new extradata, because the MP4 reader refuses several sample descriptions.
- Errors:
  - The filter is initialised when the first packet reaches the muxer (`ff_stream_add_bitstream_filter`), so a record it cannot read only matters when some packet is copied. An extradata record shorter than 7 bytes (`Invalid extradata size: N`) or a truncated record (`Global extradata truncated, ...`, including a record without the PPS count byte, which the parser accepts) then fails with `Error submitting a packet to the muxer: Invalid data found when processing input` and status 183.
  - A NAL size that overruns the packet fails that packet (`AVERROR_INVALIDDATA`). `write_packets_from_bsfs` ends on the error, and Native exits with status 183.
  - Empty packets through the filter (which `av_bsf_send_packet` would treat as a drain) are refused. The MP4 route never produces them, because `parse_packet` drops zero-size samples.
- Encoder selection and `init_muxer`, with Native's messages and statuses:
  - no video codec: `Automatic encoder selection failed Default encoder for format h264 (codec h264) is probably disabled. ...` (status 8). With a mapped audio stream the message says `codec none`;
  - a codec name containing `264`, for example `h264` or `libx264`: `Unknown encoder 'X'` (8). The reference build has no H.264 encoder;
  - no stream: `Output file does not contain any stream` (234);
  - a copied non-H.264 video stream: `h264 muxer supports only codec h264 for type video` (234);
  - a second video stream: `h264 muxer does not support more than one stream of type video` (234);
  - audio, subtitle or data streams: `h264 muxer does not support any stream of type <type>` (234).
- `-frames`, `-frames:v` and `-vframes` count copied packets from the first keyframe.

## Refused (before any output is created)

- Encoding with any other codec name, for example `-c:v mpeg4`. It is refused by name, because Native would encode and then fail in `init_muxer`.
- Time selection: `-ss`, `-t` and `-to`, on input or output. The MP4 copy path has no copy clock for time selection. The MPEG-TS and Matroska copy routes refuse these options too.
- `-bsf`, muxer options, global options other than `-y`, `-n` and `-hide_banner`, `-fflags` values other than `bitexact`/`autobsf`, and input options the respective demuxer route does not accept.
- Pipe output (`-` or `pipe:`). Outputs are virtual file paths, so `-f h264 -` is written as `-f h264 /name`.
- Inputs not listed above, for example WAV or raw video. They keep their own routes, which refuse the h264 format.

## Known differences

- After a filter error, including a filter that cannot initialise, Native leaves the file it created (with the packets written so far) and exits with 183. The port exits with 183 and publishes nothing, as every failed command does.
- Native creates (empty) output files before `init_muxer` errors with status 234. The port creates none.

## Evidence

- `tests/unit/h264-parser-key-frame.test.ts`: an independent naive restatement of the parser's `key_frame` for well-formed streams (SPS/PPS sets, recovery points, the I-slice heuristic), compared on 4000 generated packets with length sizes 1, 2 and 4, plus known-answer vectors for the failed `avcC` walks, Annex B parsing, the PPS/SPS snapshot, SEI failures and refusals, the long Exp-Golomb codes, start codes inside a NAL and the SPS truncation rules.
- `tests/unit/h264-raw-muxer.test.ts`:
  - an independent naive restatement of the filter, compared byte for byte on 4000 generated streams. The streams use length sizes 1 to 4, zero to two SPS and PPS, in-band sets, SEI, IDR and zero-size NALs, and truncated packets and records, and the errors agree;
  - known-answer vectors, warnings, new extradata and flush;
  - the `check_bitstream` decision, the `-fflags` parser, format detection and codec specifiers;
  - the Native messages and statuses of every stream check;
  - the writer's chunking, pass-through cases, the first-packet filter initialisation (an empty file without packets, status 183 with one), the output policy, cancellation, budgets, and abort on a rejected packet.
- `tests/differential/h264-raw-mux.test.ts` runs the pinned reference at test time and compares whole files byte for byte:
  - all 26 frozen MP4 inputs (including the two cropped HD inputs) and 12 MP4 option shapes: declared input, `.264`/`.H264`/`-f h264`, maps, codec spellings, `-frames`, and the `-fflags` replace/clear/re-add forms;
  - the 71 edited MP4 inputs;
  - 15 rewritten `avcC` records with duplicated, missing or mixed SPS/PPS lists, over inputs with and without in-band sets;
  - parser keyframes: `stss` tables naming later samples than the first IDR, IDR slices rewritten as non-IDR slices (reference and disposable, first or every IDR, six inputs, including outputs that stay empty because no packet is a keyframe), a recovery point SEI in and out of range, and a zero-size sample;
  - malformed `avcC` records: an SPS count or size running past the record, `lengthSizeMinusOne` 0 and 2, a record starting `00 00 01`, a 5-byte and an empty record (all empty files with status 0), and a record without the PPS count byte (status 183 from the filter, and unchanged AVCC output with `-fflags -autobsf`);
  - the 4 Matroska H.264 fixtures plus 3 option shapes;
  - the 8 MPEG-TS H.264 fixtures plus 3 option shapes;
  - the Node CLI launcher for each input family, a later `stss` entry and a mismatched length size;
  - 11 Native refusals with the same message and status and no Edge output, 5 unported shapes refused by name;
  - the status-183 filter failure.
