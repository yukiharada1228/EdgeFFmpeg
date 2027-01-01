# MPEG-TS demuxer (H.264 and MPEG audio)

MPEG-TS input is demuxed in TypeScript on the pinned FFmpeg 9.0.2 model. The
scope is one program carrying H.264 (stream types 0x1b and 0x20) and MPEG
audio (0x03, 0x04, and 0x06 private data that the content probe proves to be
MPEG audio). Other streams are recorded and refused only when selected. H.264
pictures go to the OpenH264 module (`H264BackendConfiguration`). MPEG audio
Layer III goes to the existing `mp3float` port. Native is not executed at
runtime and there is no fallback.

## Transport layer (`src/mpegts-input-ts.ts`)

This is a port of the `mpegts.c` demuxer (not `mpegtsraw`):

- **Packet size.** `get_packet_size` runs `analyze` over one 8192-byte probe
  read to choose 188, 192 (M2TS: the 4-byte extra header is skipped) or
  204 (FEC: 16 trailing bytes). Small files get the extra margin and default
  to 188, as upstream does. `mpegts_resync` handles junk and cut files.
- **PSI.** `write_section_data` reassembles sections, including several per
  packet and stuffing. It applies the CRC-32/MPEG-2 check with the per-PID
  `crc_validity` counter, so after 10 bad sections a bad section is accepted.
  Repeated identical sections are skipped (`skip_identical`).
- **PAT and PMT.** The PAT/PMT callbacks create streams in PMT order:
  - PIDs come from the PAT, and the PCR PID gets a PCR filter.
  - Stream types map through the ISO and ATSC tables (`mpegts_set_stream_info`).
    0x04 requests a codec probe with score 50. 0x06 becomes `bin_data` with
    request score 5 until its descriptors (AC-3, E-AC-3, DTS, teletext, DVB
    subtitles) or the content probe decide.
  - The ISO 639 language descriptor becomes the `language` tag.
  - HDMV/HDPR program registrations are accepted; they only affect stream types
    that the ISO table leaves unmapped.
- **PES.** `mpegts_push_data`/`new_pes_packet` reassemble bounded and
  unbounded PES packets:
  - PTS/DTS come from `ff_parse_pes_pts` (33 bits; marker bits ignored).
  - A packet is emitted early when its declared length completes, split at
    `max_packet_size` (204800), and the remaining ones are flushed in PID order
    at end of file.
  - Continuity-counter and TEI errors set `AV_PKT_FLAG_CORRUPT`, and the
    1-byte `MPEGTS Stream ID` side data is attached.
- **Header.** `read_header` stops at the first PMT and seeks back.
  `AVFMTCTX_NOHEADER` stays set because ffmpeg and ffprobe open inputs with
  `scan_all_pmts=1`.

## Parsers and the generic demux layer

`src/mpegts-input-parse.ts` ports the pieces of libavcodec that the demuxer
depends on:

- `av_parser_parse2`, `ff_fetch_timestamp` and `ff_combine_frame`.
- The H.264 parser: `h264_find_frame_end`, and `parse_nal_units` for key
  frames (IDR, recovery point SEI, single-reference I heuristic), picture type,
  `repeat_pict`, field order from `ff_h264_init_poc`, dimensions and cropping,
  profile/level, and the SPS frame rate with the x264 build check.
- The `extract_extradata` H.264 parameter-set extraction.
- The MPEG audio parser, including its running bit-rate average.

`src/mpegts-input-demux.ts` ports `demux.c`:

- **33-bit wrap.** `update_wrap_reference` with one program, and
  `wrap_timestamp` for both the add-offset and subtract-offset behaviours.
- **Probe.** The FIFO probe buffer and `probe_codec` for MPEG audio. This uses
  the `mp3_read_probe` rule of seven consecutive frames (score
  `AVPROBE_SCORE_EXTENSION + 2`).
- **Packets.** `parse_packet` and `compute_pkt_fields` (DTS order check,
  B-frame delay, 33-bit PTS/DTS wrap repair, frame durations,
  `update_initial_timestamps`/`update_initial_durations`, `pts_buffer` and
  `select_from_pts_buffer`). `has_b_frames` follows the reorder depth that the
  decoder reads from the SPS bitstream restriction.
- **find_stream_info.** `avformat_find_stream_info` as ffmpeg runs it:
  - the stop conditions (20 frame-rate deltas, extradata, first DTS, the 5/7 s
    analyze duration and the 5 MB probe size);
  - `ff_rfps_add_frame`/`ff_rfps_calculate`, the average frame rate rounding
    and the `r_frame_rate` fallback.
- **Durations.** `estimate_timings_from_pts` reads raw PES packets from the last
  250000 bytes, with retries and no parser. A stream without a final PTS keeps
  no duration, as upstream does. Then `update_stream_timings` and the
  file-size bit rate.
- **Packet reader.** The packet reader starts again from byte 0 with fresh
  parsers, as the duration estimate leaves the input. Unselected streams are
  `AVDISCARD_ALL`.

The PCR is parsed and kept per PID. As in upstream's `mpegts` demuxer,
`start_time` is the first packet PTS, not a PCR value. Only `mpegtsraw`
derives timing from the PCR.

## CLI (`src/mpegts-input-cli.ts`)

An input with `-f mpegts`, or an undeclared input whose `mpegts_probe` score
exceeds `AVPROBE_SCORE_RETRY`, is routed here. The probe grows from 2048 bytes;
a zero score ends the search.

The ffmpeg side follows these upstream functions:

- `correct_input_start_times`: the offset is the smallest start time of the
  selected streams.
- `ts_fixup`: wrap correction and the input offset.
- `ts_discontinuity_detect` (10 s threshold) and `ist_dts_update`.
- `of_streamcopy`: leading non-key packets are dropped, and audio pts is set
  to dts.
- `mux_fixup_ts`, then `ff_interleave_packet_per_dts` (DTS order, ties by
  output stream index).

Supported commands:

- **Stream copy** of any selection of H.264/MPEG-audio streams to `framecrc`
  or `framemd5`: default selection, `-map 0`, `-map 0:v`, `-map 0:a`,
  `-map 0:N`, `-c copy`/`-codec copy`/`-vcodec`/`-acodec`, `-an`/`-vn`, and
  `-bitexact`. The output carries the `#extradata` line, the side data and
  the `F=` flags.
- **H.264 decoding** of one selected video stream to `framemd5` or `framecrc`
  (rawvideo):
  - The initial reorder delay is the stream's `has_b_frames`.
  - Frames use best-effort timestamps and the VFR encoder synchronisation.
  - The encoder time base is `av_guess_frame_rate`.
- **MP3 decoding** of one selected Layer III stream through the shared
  decoded-audio passes: WAV, raw PCM, AIFF, AU and framecrc with any PCM codec.
  TS carries no skip/discard side data, so every decoded sample is written.

`ffprobe -show_streams -show_format` text is produced by
`mpegTsStreamSections`/`mpegTsFormatSection` (`src/mpegts-input-probe.ts`). It
covers every field of the default writer, including the decoder-derived H.264
values, `ts_id`, `ts_packetsize`, the dispositions and the language tag. Both
functions print the ffprobe port's MPEG-TS stream model (`src/ffprobe/mpegts.ts`)
through its shared writer, which the `FFprobe` entry point also uses for the
default and json writers (see [ffprobe entry point](ffprobe.md)).

The following are refused before any output is opened:

- Selecting AAC, AAC LATM, AC-3, E-AC-3, DTS, HEVC, MPEG-1/2/4 video,
  teletext, DVB subtitles or unresolved private data, whether for stream copy
  or for decoding. With `-c copy`, subtitle streams are auto-mapped as in
  upstream and therefore refused.
- Decoding Layer I/II.
- Scrambled packets.
- More than one program, PMT or PAT changes, PES on PIDs the PMT does not list,
  EIT tables, IOD/SL descriptors, registration descriptors on elementary
  streams, and unknown elementary stream descriptors on H.264/MPEG-audio
  streams.
- `-ss`/`-sseof`/`-t`/`-to`/`-itsoffset` (including M2TS seeking), filters,
  other outputs, and mixed copy/decode.
- For H.264: interlaced coding (`frame_mbs_only_flag` 0), HRD parameters or
  `pic_struct_present_flag` (picture timing SEI), a missing VUI bitstream
  restriction, data partitioning, slice groups, x264 builds before 44, a VUI
  colour description (ffprobe text only), and profiles outside the 8-bit 4:2:0
  decoder for decoding.
- For ffprobe: fields and format timing when any stream is left unanalyzed.
- Automatic selection among several streams of one type (use `-map`).

A cut final access unit is reported as an `invalid-data` decode error and no
output file remains. Native conceals it. Stream copy and MP3 decoding of such
files match native.

## Evidence

All fixtures come from the pinned reference muxer.
`tests/fixtures/mpegts/generate.mjs` rebuilds them from the repository's H.264
corpus (decode-order access units, with display timestamps restored by `setts`)
and the MP3 fixtures. The committed set has 11 files (`.m2t`, about 370 KB):

- B-frame H.264 with reorder depths 2 and 1, with and without SPS timing;
- CBR and VBR MP3 at 44.1, 48, 32, 22.05 and 16 kHz (0x03, 0x04, and 0x06 in
  M2TS mode);
- Layer II;
- 192-byte M2TS and 204-byte FEC framing;
- a stream that crosses the 33-bit wrap;
- AAC next to H.264.

`tests/differential/mpegts.test.ts` (7 tests) runs the pinned reference at test
time. It also builds two 1918x1078 HD cases with PES packets larger than the
duration window, a 7.2 s looped case that stops `find_stream_info` at the
analyze duration, a cut file and a junk-prefixed file:

| test | checks |
| --- | --- |
| ffprobe | full `-show_streams -show_format` text for 15 inputs (every input except the AAC one) |
| stream copy | framecrc/framemd5 with default selection, `-map 0`, `-map 0:v`, `-map 0:a` |
| decoding | H.264 to framemd5 and framecrc; MP3 to WAV s16/f32 and raw s16le |
| AAC | the video of an H.264+AAC file copied and decoded; every AAC selection refused with no output |
| spellings and launcher | `-f mpegts`, `-codec`, `-vcodec/-acodec`, `-map 0:1 -map 0:0`, `-an -map 0:v:0`, `-bitexact`, and the Node launcher `tools/cli/run.mjs` |
| errors | no stream left (exit 234, like native); Layer II decoding and `-ss` refused while native proceeds; a cut access unit leaves no output |

In total, 131 CLI commands are compared byte for byte.

`tests/unit/mpegts.test.ts` (16 tests) needs no native binary and no codec
module:

- CRC-32, PES timestamps and the sync analysis against bitwise or naive
  restatements.
- Packet-size detection.
- H.264 access-unit splitting against an AUD-delimited restatement, and MPEG
  audio frame splitting and the bit-rate average against a header walk.
- ffprobe text and 34 copy/WAV outputs against the native digests in
  `tests/fixtures/mpegts/manifest.json`.
- Declared and undeclared input, refusals on synthetic PSI edits (scrambling,
  HEVC, AC-3, teletext, DVB subtitles, an unknown descriptor, two programs),
  language tags and cancellation.

Evidence comes from the current darwin-arm64 host only. Seeking, PCR-based
timing, multiple programs, AAC/AC-3 parsers and decoders, HEVC, subtitles,
interlaced H.264, the Workers runtime suite and Linux reference parity remain
unfinished.
