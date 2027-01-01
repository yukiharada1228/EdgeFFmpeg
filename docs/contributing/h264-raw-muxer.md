# Raw H.264 muxer (`-f h264`, `.h264`/`.264`) and `h264_mp4toannexb`

A port of the pinned FFmpeg 9.0.2 raw `h264` muxer (`libavformat/rawenc.c` `ff_h264_muxer`, commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for stream copy, with the `h264_mp4toannexb` bitstream filter (`libavcodec/bsf/h264_mp4toannexb.c`) that the muxer inserts through `check_bitstream` when the input is AVCC. Output files are byte-identical to the pinned reference. Provenance is in `packages/avcodec/NOTICE-H264-MP4TOANNEXB` and `packages/avformat/NOTICE-H264-RAW-MUXER`.

## Modules

- `packages/avcodec/src/bsf/h264-mp4toannexb.ts`: the bitstream filter as a reusable class (`H264Mp4ToAnnexB`), plus `h264NeedsMp4ToAnnexB` (`h264_check_bitstream`). It does no I/O and knows nothing about the muxer, so a later MPEG-TS muxer can reuse it.
- `packages/avformat/src/h264-raw-output.ts`: the muxer. It holds the output format test, the option preflight, the encoder-selection and `init_muxer` stream checks, the `-fflags` flag parser, and the packet writer with the auto-inserted filter.
- The routes call one writer:
  - `h264-raw-mp4.ts` for MP4/MOV input, declared `-f mp4|mov|m4a` or an undeclared input whose first box is `ftyp`;
  - `executeMatroskaH264Raw` in `matroska-input.ts`;
  - `executeH264Raw` in `mpegts-input-cli.ts`.

## Routes

| Input | Extradata the filter sees | Packets |
|---|---|---|
| MP4/MOV `avc1`/`avc3` | the `avcC` record (`mov_read_glbl`) | every sample of the selected track in demux order, from the first keyframe (`of_streamcopy`). Samples that an edit list flags as discarded are still written, as Native does |
| Matroska `V_MPEG4/ISO/AVC` | the `avcC` CodecPrivate | the framecrc copy route's clock (`matroskaCopyClock`): first keyframe, frame limit, header-stripping prefix restored |
| MPEG-TS H.264 | the Annex B parameter sets `extract_extradata` found (or none) | the parsed access units from the first keyframe |

The output format is `-f h264`, or no `-f` and a name ending in `.h264` or `.264`, compared case-insensitively as `av_match_ext` does. Only one stream is ever written. `map_auto_audio` only runs when the muxer has a default audio codec, and `h264` has none. So without `-map`, only the best video stream is selected, and audio needs an explicit `-map`, which the muxer then rejects.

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
  - A NAL size that overruns the packet fails that packet (`AVERROR_INVALIDDATA`). `write_packets_from_bsfs` ends on the error, and Native exits with status 183.
  - Before any output, the port fails on: an extradata record shorter than 7 bytes (`Invalid extradata size: N`), a truncated record, and empty packets (which `av_bsf_send_packet` would treat as a drain).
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

- After a filter error, Native leaves the packets written so far and exits with 183. The port exits with 183 and publishes nothing, as every failed command does.
- For an MP4 whose `avcC` is shorter than 7 bytes, Native's demuxer cannot find the codec parameters, and it writes an empty file with status 0. The port refuses the input before any output.
- Native creates (empty) output files before `init_muxer` errors with status 234. The port creates none.

## Evidence

- `tests/unit/h264-raw-muxer.test.ts`:
  - an independent naive restatement of the filter, compared byte for byte on 4000 generated streams. The streams use length sizes 1 to 4, zero to two SPS and PPS, in-band sets, SEI, IDR and zero-size NALs, and truncated packets and records, and the errors agree;
  - known-answer vectors, warnings, new extradata and flush;
  - the `check_bitstream` decision, the `-fflags` parser, format detection and codec specifiers;
  - the Native messages and statuses of every stream check;
  - the writer's chunking, pass-through cases, the output policy, cancellation, budgets, and abort on a rejected packet.
- `tests/differential/h264-raw-mux.test.ts` runs the pinned reference at test time and compares whole files byte for byte:
  - all 26 frozen MP4 inputs (including the two cropped HD inputs) and 12 MP4 option shapes: declared input, `.264`/`.H264`/`-f h264`, maps, codec spellings, `-frames`, and the `-fflags` replace/clear/re-add forms;
  - the 71 edited MP4 inputs;
  - 15 rewritten `avcC` records with duplicated, missing or mixed SPS/PPS lists, over inputs with and without in-band sets;
  - the 4 Matroska H.264 fixtures plus 3 option shapes;
  - the 8 MPEG-TS H.264 fixtures plus 3 option shapes;
  - the Node CLI launcher for each input family;
  - 11 Native refusals with the same message and status and no Edge output, 5 unported shapes refused by name;
  - the status-183 filter failure.
