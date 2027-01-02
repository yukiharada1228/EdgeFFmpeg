# MPEG-TS muxer (`-f mpegts`, `.ts`/`.m2t`/`.mts`)

A port of the pinned FFmpeg 9.0.2 `libavformat/mpegtsenc.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) with its default options, for stream copy. Examples: `ffmpeg -i in.mp4 -c copy out.ts`, `-c:v copy -an`, `-map`, `-f mpegts`. Output files are byte-identical to the pinned reference. Nothing is decoded or encoded.

Provenance is in `packages/avformat/NOTICE-MPEGTS-MUXER`. The code is in these files:

| File | Contents |
|---|---|
| `packages/avformat/src/mpegts-mux.ts` | The muxer (`MpegTsMuxer`): PSI tables, PCR, PES packets, stuffing, audio PES grouping, the H.264 access unit delimiter and the nested adts muxer for raw AAC. It does no I/O. |
| `packages/avformat/src/mpegts-output.ts` | Format detection and option checks, the CLI timestamp path (`of_streamcopy`, `mux_fixup_ts`, `av_rescale_delta`), the `mux.c` layer (auto-inserted `h264_mp4toannexb`, DTS interleaving, `avoid_negative_ts`), and one route per input family. |

Reused modules: `H264Mp4ToAnnexB` and `H264ParserKeyFrames` (avcodec), `adtsConfigFromExtradata`/`adtsFrameHeader` (containers), the MP4 reader with `prepareMp4CopyClock`/`mapped`, the mp3 demuxer, the MPEG-TS demuxer with its timestamp fixer, and `mpegCrc32`, a pure function from the demuxer.

## Routes

The output format is `-f mpegts`, or a name ending in `.ts`, `.m2t` or `.mts` without `-f`. The extension match ignores case, as `av_match_ext` does. `mpegts_init` switches to `m2ts_mode` for a `.m2ts` name, even with `-f mpegts`. That mode is refused for stream copy; it is ported for pcm_bluray encoding of WAV input (with `-mpegts_m2ts_mode`), see [pcm_dvd, pcm_bluray and planar PCM](pcm-dvd-bluray-planar.md).

| Input | Streams | Notes |
|---|---|---|
| MP4/MOV, declared `-f mp4/mov/m4a` or with `ftyp` first | H.264 (`avc1`/`avc3`), AAC | H.264 key flags come from the h264 parser, as `mov.c` sets `AVSTREAM_PARSE_HEADERS`. Zero-size samples are dropped. The AVCC packets go through `h264_mp4toannexb` when `mpegts_check_bitstream` asks for it. |
| MP3/MP2 files, declared `-f mp3` or probed by the mp3 demuxer | MP3, MP2 | The ID3 `title` (or `service_name`) and `service_provider` tags name the service, as the CLI copies global metadata. |
| MPEG-TS, declared `-f mpegts` or probed | H.264, MP3, MP2 | A remux through the mpegts demuxer port, with its `ts_offset`, wrap correction and discontinuity handling. |

Matroska input is refused, whether declared or probed. Native writes its FLAC tracks as private data streams that readers do not recognise.

### Stream selection

Without `-map`, `map_auto_video` runs, then `map_auto_audio`. The mpegts muxer has default video and audio codecs but no subtitle or data codec, so only video and audio are selected.

- With several MP4 video tracks, the score uses the dimensions the H.264 decoder reports after `avformat_find_stream_info`. Every candidate must be H.264 with a readable SPS, and the winner must be the same whether the sample entry or the cropped SPS dimensions are scored. Otherwise the request is refused with a hint to use `-map`.
- With several audio tracks, the choice uses the ADTS route's decoder-reported AAC channel counts, and ambiguous cases are refused.
- MPEG-TS input with several candidates of one type needs `-map`.
- Every selected stream must be copied. Without `-c copy` Native would encode with the default `mpeg2video`/`mp2` encoders, which are not ported, so the request is refused.

## What is ported

### Muxer (`mpegtsenc.c`)

- **Defaults:** VBR (`muxrate` 1), one service (sid 1, PMT PID 0x1000), elementary PIDs from 0x100 in output order, `transport_stream_id` 1, `original_network_id` 0xff01, `tables_version` 0, `service_type` digital TV, `pes_payload_size` 2930 (after `mpegts_init`'s rounding), `pat_period` 0.1 s, `sdt_period` 0.5 s, `omit_video_pes_length` 1, no flags.
- **Sections:**
  - The PAT, the PMT and the SDT (provider `FFmpeg`, service `Service01` unless metadata names them) use the CRC-32/MPEG-2 of `av_crc`. Sections are split over packets with `0xff` fill, and each table keeps its own continuity counter, starting at 0.
  - `encode_str8` adds the 0x15 UTF-8 marker only when a name is valid UTF-8 (as `GET_UTF8` checks it) and has a multibyte character.
  - A name longer than 255 bytes (254 with the marker) makes `mpegts_add_service` fail: it logs `Too long service or provider name`, and `mpegts_init` returns `AVERROR(ENOMEM)`, so the CLI ends with `Could not write header (incorrect codec parameters ?): Cannot allocate memory` and exit 244. Names that overflow the SDT would fail the same way without the log line. One service cannot reach that limit.
- **PMT:**
  - The PCR PID is the first video stream, or else the first stream.
  - The stream types are H.264 0x1b, AAC 0x0f, and MP2/MP3 0x03, or 0x04 below 32 kHz.
  - Audio streams with a `language` tag of three or more characters get the ISO 639 descriptor. This includes `und`, because the muxer compares the pointer with its own `"und"`. Comma-separated codes share one descriptor, and parts that are not three letters are skipped.
  - The `audio_type` byte of each code comes from the stream disposition: clean effects 1, hearing impaired 2, visual impaired 3 (in that priority), else 0. A stream with one of those dispositions and no language gets the `und` default. The CLI copies the input disposition to the output stream (`set_dispositions`). From MP4, the dispositions come from `mov_read_kind` over the track's `kind` boxes (`urn:mpeg:dash:role:2011`, matched as prefixes by `av_strstart`): `caption` sets hearing impaired and captions, `description` sets visual impaired and descriptions, and `commentary`, `dub` and `forced-subtitle` set dispositions the PMT ignores. The MPEG-TS input port refuses `audio_type` dispositions, and MP3 input has none.
- **Tables:** `retransmit_si_info` is called for every TS packet of a PES, with the PCR `(dts - max_delay) * 300`. The SDT comes first, then PAT+PMT. The PAT and PMT are forced before the first packet of a video key frame that follows a non-key payload.
- **PCR:**
  - The PCR period is `enable_pcr_generation_for_stream`'s VBR rule: the largest multiple of the frame period below 100 ms.
  - For video the frame period comes from `avg_frame_rate` (`mov.c`'s stts totals, or the demuxer's for MPEG-TS input). For audio it comes from `av_get_audio_frame_duration2(par, 0)`. For AAC that is 0, which means the warning `frame size not set` and 512 samples.
  - Without a rate, every payload start carries a PCR.
  - Key frames always carry a PCR on the PCR stream, together with the random access indicator.
- **PES packets:**
  - Stream ids are 0xe0 for video and 0xc0 for audio.
  - The header has the PTS, and the DTS when it differs.
  - Video packets have a zero length. Audio lengths are zeroed above 0xffff.
  - The last TS packet is filled through its adaptation field. An existing field grows. A new one is a single length byte, or a length, a zero flags byte and `0xff`.
- **Audio grouping:** audio packets are queued into one PES until the next packet would exceed 2930 bytes, or its DTS is 0.35 s (`max_delay / 2`) past the queued one. Packets larger than 2930 bytes go out alone. `mpegts_write_flush` writes the remaining queues in stream order.
- **Timestamps:** `max_delay` is the CLI's 0.7 s. The muxer adds 1.4 s to PTS and DTS, and starts the PCR at 0.7 s plus the first DTS.
- **H.264:**
  - Every picture gets an access unit delimiter (`00 00 00 01 09 f0`) unless it has one. A key IDR picture without an in-band SPS also gets the stream extradata, but only when that extradata is Annex B (`AV_RB24 <= 1`). An AUD found later in such a packet is moved to the front. The NAL walk is `avpriv_find_start_code`, including the state left at the end of the buffer.
  - The first packet of a stream without a start code fails: `h264 bitstream malformed, no startcode found, ...`. Later ones log a warning.
- **AAC:**
  - When the stream has extradata, `mpegts_init` builds the nested adts muxer. Its refusals fail the header: `Could not write header (incorrect codec parameters ?): ...`, exit 183.
  - Raw packets get the 7-byte ADTS header, with the PCE once for channel configuration 0. Packets that already start with the 0xfff syncword pass through.
  - Packets shorter than 2 bytes fail with `AAC packet too short`.
  - Frames above the ADTS limit fail with `frame size too large`.
  - Without extradata, the raw packets are written as they are, after the `AAC bitstream not in ADTS format and extradata missing` warning.

### Muxing layer (`mux.c`, `fftools`)

- **Timestamps:**
  - `ts_offset` is `-ic->start_time` (for MPEG-TS, `correct_input_start_times` over the used streams).
  - For MPEG-TS input, `ts_discontinuity_detect` applies the 10 s `dts_delta_threshold`. The demuxer's `last_ts` starts at 0, not `AV_NOPTS_VALUE`, so the first packet of the file is checked against 0 for an inter-stream discontinuity.
  - `of_streamcopy` drops each stream's leading non-key packets, and sets audio PTS to DTS.
  - `mux_fixup_ts` rescales to 1/90000: `av_rescale_delta` through the `1/sample_rate` clock for audio, and `av_packet_rescale_ts` for video. It then applies the invalid-DTS median and the non-monotonic repair. mpegts lacks `AVFMT_TS_NONSTRICT`, so each DTS must exceed the previous one.
- **Key flags:** audio codecs are intra-only, so `prepare_input_packet` marks every audio packet as key. The muxer then sets the random access indicator on each audio PES.
- **`check_bitstream`:** `mpegts_check_bitstream` decides on the first H.264 packet, when `AVFMT_FLAG_AUTO_BSF` is set. It inserts the filter when that packet is at least 5 bytes long, has no 4-byte start code, and either has no 3-byte start code or the extradata starts with `configurationVersion` 1.
  - `-fflags` uses the AVOption flag syntax. A bare `bitexact` drops `autobsf`, and Native then fails on the first AVCC packet.
  - The codec parameters keep the `avcC` record, so MP4 sources never get the extradata insertion.
- **Interleaving:** `ff_interleave_packet_per_dts` is simulated over the packets in demux order. The buffer is kept sorted by DTS, then by stream index. After each packet, the head is written while every output stream has a buffered packet. It is also written while the newest buffered DTS of some stream is more than `max_interleave_delta` (10 s, in `AV_TIME_BASE` units after `av_rescale_q`) past the head's DTS. `av_write_trailer` writes the rest in buffer order. So when one stream sits far ahead of another in file order, its head can go out before lower-DTS packets of the other stream that arrive later. A plain DTS merge would order those differently. The unit suite checks this against a packet-by-packet simulation.
- **`avoid_negative_ts`:** the auto mode resolves to `MAKE_NON_NEGATIVE` for mpegts. The first written packet, which has the smallest DTS, sets the offset for every stream.

## Refused (before any output is created)

- M2TS output (`.m2ts`).
- The muxer AVOptions (`-mpegts_*`, `-muxrate` CBR, `-pes_payload_size`, `-pcr_period`, `-pat_period`, `-sdt_period`, `-nit_period`, `-tables_version`, `-omit_video_pes_length`), plus `-muxdelay`, `-muxpreload`, `-max_interleave_delta`, `-avoid_negative_ts`, `-output_ts_offset`, `-hls_*`, `-metadata`, `-frames`, `-ss`/`-t`/`-to`, `-itsoffset`, `-bsf` and other options. The command parser refuses most of them already.
- `-fflags` values other than `bitexact`/`autobsf`.
- Encoding.
- Pipe output.
- Non-H.264 video (HEVC, `mp4v`, ...) and non-AAC MP4 audio.
- MPEG audio layer I, which Native writes as a private data stream.
- AAC in MPEG-TS input, because the demuxer port does not read it.
- Subtitle and data streams.
- Matroska input.
- MP4 `udta`/`meta` items other than the encoder tag. A title would become the service name.
- MP4 track `kind` boxes that `mov_read_kind` rejects (Native then fails to read the header), and track `udta` boxes this reader cannot walk.
- An audio-only AAC output whose AudioSpecificConfig leaves SBR unsignalled (AAC-LC without a sync extension). `avformat_find_stream_info` runs the AAC decoder, and implicit SBR found in the first packet doubles the sample rate that sets the PCR period. This is refused after the header checks, so Native's header errors still come first. Native-encoded AAC signals `sbr 0` and is accepted.
- Audio timestamps that would depend on the AAC frame size or sample rate the decoder reports. Each `av_rescale_delta` candidate is evaluated, and the request is refused when they disagree. The frozen corpora never hit this.

## Known differences

- After a muxer or filter failure, Native leaves the file it created (0 bytes when the first packet or the header fails) and exits 183 (244 for the service name failure). The port exits with the same status and messages and publishes nothing.

## Evidence

- `tests/unit/mpegts-muxer.test.ts`:
  - The whole muxer is compared with a naive restatement on 400 generated H.264 + AAC/MP2/MP3 streams. The restatement uses a bitwise CRC, builds each PES whole, and splits it with prose stuffing rules. The streams cover multi-packet PES packets, stuffing in the first and last packets, audio grouping and flushes, oversized audio, language descriptors, PCR periods, key frames and reversed stream orders.
  - Known-answer PAT/PMT/SDT bytes.
  - The AUD and extradata insertion against a linear NAL scan, on 3000 generated packets.
  - `avpriv_find_start_code` against a linear scan, and `mpegts_check_bitstream`.
  - `encode_str8` against a prose `GET_UTF8`.
  - `av_rescale_delta` known answers.
  - `ff_interleave_packet_per_dts` with the `max_interleave_delta` flush against a plain-array packet-by-packet simulation on 1000 random arrival orders, half of them with DTS steps large enough to reach the 10 s flush, and a known answer where one stream is 11 s ahead in file order.
  - The PMT `audio_type` for each disposition against a restatement of the descriptor.
  - Format detection, option preflight and refusals.
  - Muxer failures and the writer's policy order, header errors, aborts and cancellation.
- `tests/differential/mpegts-muxer.test.ts` runs the pinned reference at test time. Files are compared byte for byte on the backend API, and on the Node CLI launcher for each input family:
  - all 26 frozen H.264 MP4 inputs, including the two cropped HD inputs and automatic selection among the tracks of `multi.mp4`;
  - 4 multi-track maps;
  - the 71 edited MP4 inputs;
  - H.264 + AAC at 10 rates, 1 and 2 channels, with video-only and audio-only outputs;
  - 5.1, a PCE layout and faststart;
  - a 41-loop video, and a 30 s A/V file (SI retransmission, audio PES grouping) in both map orders;
  - 15 s of audio with a 0.24 s video, in both map orders, where the interleaver flushes on `max_interleave_delta` after the video ends;
  - MP4 audio with `kind` dispositions (hearing impaired with and without a language, visual impaired, both, commentary + dub, captions, with video, and edited `kind` values and schemes), with the PMT `audio_type` checked;
  - 30 s H.264 + MP3 MPEG-TS inputs with the audio spread evenly over the file (audio starting 0, 12, 15 and 20 s in), in both map orders, where the `max_interleave_delta` flush reorders packets, and 3 inputs that start with audio 15 s past the stream start (the demuxer's `last_ts` of 0);
  - 30 s and 3 short audio-only AAC files;
  - 13 command spellings;
  - every MP3/MP2 fixture (50), including ID3 titles;
  - 10 MPEG-TS remuxes plus 5 option shapes.
- The same file also covers:
  - Edge's output read back by Edge's demuxer (framecrc equal to Native reading the same bytes), and a second remux;
  - Native's failures (the `-fflags` start code failure, no stream, four ADTS header refusals, three service names `encode_str8` rejects) with the same message and status, plus the 255-byte and 254-byte UTF-8 names that fit;
  - refusals before output.
- `tests/differential/mpegts-muxer-corpus.test.ts` sends all 2525 frozen MP4 corpus inputs through `-c copy`:
  - 1968 files are identical;
  - 444 fail as Native fails (432 ADTS header refusals, 12 `sample rate not set`);
  - 113 are refused by name (MPEG-4 part 2 video).
