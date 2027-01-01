# Ogg demuxer and muxers (`-f ogg`, `.ogg`/`.oga`/`.opus`)

A port of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavformat/oggdec.c` with the FLAC, Vorbis, Opus and skeleton parsers, and of `libavformat/oggenc.c` (the `ogg`, `oga` and `opus` muxers). Ogg files carrying one FLAC, Vorbis or Opus stream are demuxed, copied, listed, probed and decoded (FLAC through the FLAC backend, Vorbis and Opus through the [Vorbis](vorbis.md) and [Opus](opus.md) decoder routes); Ogg files are written by FLAC encoding or by stream copy. Output files and listings are byte-identical to the pinned darwin-arm64 reference. Capabilities: `demuxer.ogg`, `muxer.ogg`, `muxer.oga`, `muxer.opus` (all `partial`).

Provenance: `packages/containers/NOTICE-OGG` (oggdec.c and oggparsevorbis.c also carry the MIT notice in `packages/containers/COPYING.MIT.oggparsevorbis`) and `packages/avformat/NOTICE-OGG`.

## Code

| File | Role |
|---|---|
| `packages/containers/src/ogg/demux.ts` | `demuxOgg`: page reading with resynchronisation and CRC checks, packet assembly, the codec header/packet callbacks, `ogg_get_length` (with `ogg_save`/`ogg_restore`/`ogg_reset`), `ogg_calc_pts` and the packet side data. It works over the whole file in memory. |
| `packages/containers/src/ogg/vorbis-parser.ts` | `vorbis_parser.c`: the mode block flags of the setup header and the packet durations. |
| `packages/containers/src/ogg/xiph.ts` | The page CRC, `avpriv_split_xiph_headers`, `av_xiphlacing`. |
| `packages/containers/src/ogg/dict.ts` | `av_dict_set` order, `ff_metadata_conv` with the Vorbis comment table, `av_packet_pack_dictionary`. |
| `packages/containers/src/ogg/mux.ts` | `OggMuxer`: serial numbers, header packets, VorbisComment writing, page filling, granule positions, CRC, EOS. No I/O. |
| `packages/containers/src/ogg/encode-mux.ts` | The registry's `ogg` and `oga` descriptors: FLAC encoding (the `encoder.flac` port) on the PCM path, and the muxer AVOptions. |
| `packages/avformat/src/ogg-input-timing.ts` | `compute_pkt_fields` with the complete-frame flac parser, the stream start time, and the CLI copy clock (`ts_offset`, `ts_discontinuity_detect`, `of_streamcopy`, `mux_fixup_ts`). |
| `packages/avformat/src/ogg-input.ts` | Detection, stream parameters, selection, the framecrc/framemd5 listing, Ogg and Matroska copy, FLAC decoding. |
| `packages/avformat/src/ogg-output.ts` | Output detection and options, the metadata the muxer receives, FLAC-file copy into Ogg. |
| `packages/avformat/src/ffprobe/ogg.ts` | ffprobe streams, format and `-show_packets` rows. |

## Demuxing

- **Detection.** `ogg_probe`: `OggS`, a zero version byte and a flags byte up to 7 (score 100), or `-f ogg`.
- **Pages.** The sync search, the seek back to the last page start after a failed sync, the CRC with the CRC field read as zero, the version check (both skip the page), buffering of continued packets and the "first segment after a continuation" discard. A new serial number after data packets is a chained stream: refused. New serials during the end-of-file pass fail as `ogg_new_stream` does between save and restore.
- **Headers.** Codecs are found by the `ogg_codecs` magic table. Only FLAC (`\x7fFLAC`), Vorbis, Opus and the skeleton are ported:
  - FLAC: STREAMINFO (34 bytes) as extradata, time base `1/rate`, `need_parsing = HEADERS`; the Vorbis comment becomes stream metadata.
  - Vorbis: the identification header (channels, rate, the unsigned nominal bit rate, block size checks), the comment header (metadata, then the extradata copy truncated to the vendor string), the setup header and the xiph-laced extradata (`fixup_vorbis_headers`) that initialises the Vorbis parser. The comments also become `AV_PKT_DATA_STRINGS_METADATA` on the first packet.
  - Opus: OpusHead as extradata, pre-skip as `initial_padding` and start trimming, 48 kHz, 80 ms seek preroll; OpusTags as stream metadata.
  - Skeleton: `fishead`/`fisbone`; a fisbone's start granule sets the target stream's `start_time`. The skeleton is a data stream without packets. Presentation times in `fishead` are refused.
  - `ff_vorbis_comment`: `;` appending of repeated keys, C-string truncation at NUL, case-insensitive keys, then `ff_metadata_conv` (`ALBUMARTIST` → `album_artist`, `TRACKNUMBER` → `track`, `DISCNUMBER`, `DISCSUBTITLE`, `DESCRIPTION` → `comment`).
- **Durations** (`ogg_get_length`): the last granule of each stream from the last 65307 bytes, minus the start time, with the second pass from `data_offset` that can set it. Side effects on the streams (the Vorbis and Opus start times, and the shared codec private state such as Opus `need_comments`) persist across the restore as in upstream.
- **Timestamps** (`ogg_calc_pts`): the page granule applies to the packet after the last one completed on the page; the first packet gets 0. Vorbis measures the first page with the parser (`granule - durations`, the Ticket3710 hack, start time `max(lastpts, 0)`) and trims the last packet of the EOS page: its duration is an `unsigned int`, so a negative remainder wraps to a large value, exactly as Native prints it. Opus measures the first page unless it is the EOS page, subtracts the pre-skip and trims the EOS packet with `AV_PKT_DATA_SKIP_SAMPLES`.
- **demux.c.** FLAC packets go through the complete-frame flac parser (`frame_header_is_valid` including the CRC-8 and first subframe checks), whose block size gives the duration. `compute_pkt_fields` fills missing PTS from `cur_dts` with `av_add_stable`, sets DTS = PTS and the key flag (all three codecs are intra-only), and `update_initial_timestamps` sets the FLAC start time.

## Routes

| Input | Output | Notes |
|---|---|---|
| Ogg | `-c copy` to `ogg`, `oga`, `opus` (`-f` or extension) | Stream metadata is copied; `-frames`, `-map 0`, `0:0`, `0:a`, `0:a:0` (optional `?`), `-an`, `-page_duration`, `-serial_offset`. |
| Ogg | `-c copy -f framecrc` / `-f framemd5` | With the skip-samples, strings-metadata side data columns. |
| Ogg FLAC | `-c copy` to Matroska (`-bitexact`) | `A_FLAC` through the matroska muxer port, stream tags as the track Tag. |
| Ogg Vorbis, Opus | `-c copy` to Matroska or WebM (`-bitexact`) | `A_VORBIS`/`A_OPUS` through the matroska port (see [WebM muxer](webm-mux.md)); Ogg FLAC to WebM fails like Native. |
| Ogg FLAC | decoded PCM outputs | The frames behind `fLaC` + STREAMINFO go through the FLAC backend (needs the FLAC codec module). |
| Ogg Vorbis, Opus | decoded PCM outputs | The vorbis and opus decoder routes ([Vorbis decoder](vorbis.md), [Opus decoder](opus.md)). |
| FLAC file | `-c copy` to `ogg`, `oga`, `opus` | The FLAC copy route's selection and `-ss`/`-t`/`-to` timing; the Vorbis comments are global metadata, which `ogg_init` copies into the stream's comment header. |
| WAV (no tags beyond ISFT), raw PCM | `ogg`, `oga` (FLAC, the default codec) | The FLAC encoder with every option it supports; one pass, because `ogg_build_flac_headers` uses the encoder's initial STREAMINFO and `ogg_write_packet` drops the final extradata-only packet. |
| Ogg | `ffprobe -show_format`, `-show_streams`, `-show_packets` | Default and json writers, `-select_streams`, `-f ogg`. |

### The muxer

- `ogg_init`: time base `1/sample_rate` (`1/48000` for Opus); serial number `index + serial_offset` under `-fflags +bitexact`/`-bitexact`, else `av_get_random_seed` (Web Crypto random bits); global metadata copied into the stream metadata with `AV_DICT_DONT_OVERWRITE`, then converted to the Vorbis names.
- Headers: FLAC's 51-byte mapping packet and a `0x84` metadata block with the comment; OpusHead and `OpusTags`; the Vorbis identification and setup headers from the xiph extradata with a rebuilt comment header and framing bit. Vendor `ffmpeg` under bitexact, `Lavf63.1.102` otherwise.
- Pages: 255-segment and 65025-byte limits, the continued-packet flag, the `page_duration` flush (default 1 s, in `AV_TIME_BASE` units from the previous page's granule), `ogg_compare_granule` insertion, pages written once two are buffered, EOS on the last page. Granules are `pts + duration` (plus the pre-skip for Opus).
- The CLI's metadata: `copy_metadata` (global tags without `creation_time`, `company_name`, `product_*`, `duration` under `-t`), mux.c's `encoder` tag (set, or removed under bitexact), `set_encoder_id` for FLAC encoding (`Lavc flac` under bitexact, `Lavc63.1.102 flac` otherwise).
- The copy clock: `ts_offset = -start_time`, the 10 s discontinuity correction of `AVFMT_TS_DISCONT` inputs (the demuxer's `last_ts` starts at 0), audio PTS = DTS and the monotonic DTS repair (non-strict for `ogg`, strict for `oga`/`opus`). No scoped codec has an audio frame duration, so `av_rescale_delta` takes its simple branch. Negative timestamps are kept (`AVFMT_TS_NEGATIVE`).

## Refused (before any output is created)

- Theora, Speex, VP8, Dirac, OGM, old-style `fLaC` streams and streams without a known magic; Ogg files with more than one audio stream, or data streams other than the skeleton; chained streams; in-band header or comment packets after the headers (restarted streams, metadata updates).
- `METADATA_BLOCK_PICTURE` (attached pictures), `CHAPTERxxx` (chapters) and `REPLAYGAIN_*` comments; Opus channel mapping families other than 0 and 1; Vorbis with more than eight channels; STREAMINFO the FLAC decoder rejects; FLAC packets whose header the parser rejects; a first packet without a timestamp; packets without a timestamp or duration; a packet the codec parser rejects mid-stream (Native stops demuxing there).
- Decoding Vorbis or Opus (no decoders in the port); re-encoding Ogg or FLAC input into Ogg (no `-c copy`); Opus, Vorbis or other encoders; the `ogv` and `spx` muxers; Ogg output from inputs other than Ogg, FLAC, WAV and raw PCM; Ogg input with `-ss`/`-t`/`-to`/`-itsoffset` (Ogg seeking is not ported), `-metadata`, `-map_metadata`, mixed copy and decoding, several outputs, `-filter_complex`; decoded Ogg FLAC to framecrc/framemd5/Matroska/AVI/FLAC/Ogg and `-frames` on decoded audio; non-decimal or out-of-range `-serial_offset`/`-page_duration` (Native's range error, exit 222); pipes.
- ffprobe: Ogg files with a skeleton or several logical streams; `-show_packets` on other inputs.

## Known differences

- An input whose headers or first data packet run past the end fails with Native's `Error opening input: End of file` and exit status 187; ffprobe prints `<file>: End of file`. Native's `CRC mismatch!` log lines are not reproduced (the CLI diagnostics and ffprobe stderr omit them). Other header failures are reported as invalid data without Native's exact message and status.
- Native's `ogg_read_timestamp`/seek paths are not ported, which is why time selection on Ogg input is refused.
- The whole input is held in memory, bounded by a quarter of `maxResidentBytes`.

## Evidence

- `tests/unit/ogg.test.ts`: the CRC against a bitwise restatement; `ogg_probe`; 120 re-paged synthetic Opus streams against a naive page reader and the prose Opus pts, pre-skip and end-trimming rules; 150 muxer runs against a prose restatement of `oggenc.c`'s page filling with five `page_duration` values, round-tripped through the demuxer; `frame_header_is_valid` against 2000 generated headers with their CRC-8; the Vorbis parser on the Native fixture; `av_dict_set` and metadata conversion order; option parsing and format detection; the discontinuity and DTS repair rules; the committed Native fixtures' recorded framemd5 listings and copy digests on an in-memory filesystem; ffprobe packet rows; refusals, the input budget and cancellation with nothing written.
- `tests/differential/ogg.test.ts` runs the pinned reference at test time:
  - 22 Native-encoded inputs (FLAC at 8/44.1/48/96 kHz, 1/2/6/8 channels, 16/24-bit, tags, page durations, a non-bitexact file and an 8-channel file with 64 KiB+ packets; Vorbis at 22.05/44.1/48 kHz including a single-page file; Opus mono/stereo with several frame sizes and bit rates) copied into all three muxers (65 files), plus 8 option, map and frame-limit variants;
  - their framemd5 and framecrc listings (45);
  - 14 FLAC encodes from WAV and raw PCM (rates, 6 channels, 12 s, `page_duration`, `serial_offset`, compression levels, `-lpc_type`, `-t`, a 44-sample file, an ISFT-tagged WAV) and 8 FLAC-file copies (tags, 24-bit, time selection, the opus muxer);
  - 6 non-bitexact outputs identical after zeroing the serial number and CRC, with fresh serials per run;
  - 5 Matroska copies (FLAC, Vorbis, Opus) and 7 FLAC decodes;
  - 48 crafted inputs (re-paged with 7-segment pages, one packet per page and three packets per page, resync garbage, a corrupt page, a truncated end, a cut stream starting mid-way, a skeleton) through framemd5 and copy (94 identical, 2 Native `End of file` failures reproduced);
  - 384 ffprobe command lines in six writer/option variants on the Node filesystem and an in-memory filesystem with 1000-byte reads (stdout and status; stderr where Native logs no CRC mismatch), the Node ffprobe launcher, and the skeleton/`-show_packets` refusals;
  - the Node CLI launcher on seven routes (Opus decoding included), and 13 refusals of commands Native completes (Vorbis/Opus output time selection after decoding, re-encoding, time options, `-metadata`, Opus/Vorbis encoding, chained, multiplexed and Theora inputs) plus the `-serial_offset` range error.
