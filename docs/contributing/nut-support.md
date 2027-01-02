# NUT container scope

`packages/containers/src/nut/` ports the NUT muxer and demuxer from `libavformat/nut.c`, `nutenc.c` and `nutdec.c` (pinned FFmpeg 946fcce0, see `packages/containers/NOTICE-NUT`) for **one PCM audio stream**. It is registered as `nut` by one line in `packages/containers/src/registry.ts` (`export {nut} from './nut/descriptor.js';`), so the finite PCM backend routes it like every other container. The modules are:

| File | Role |
|---|---|
| `nut/common.ts` | Startcodes, frame-code flags, the PCM codec tags, `put_v`/`put_s`/`put_str`, `ff_lsb2full` and the `ff_crc04C11DB7_update` checksum. |
| `nut/mux.ts` | `buildNutFrameCodes`, `nutHeaderBytes`, `validateNutOutput` and `muxNut` (headers, syncpoints, frames, index). |
| `nut/demux.ts`, `nut/reader.ts` | `probeNut` and `openNut`: header, info, index and frame parsing, and packet reads that start from the index. |
| `nut/options.ts` | The `-syncpoints`, `-write_index` and `-f_strict`/`-strict` output options. |
| `nut/descriptor.ts` | The registry descriptor. |
| `pcm-native-packets.ts` | `nativePcmPacketSizes`: the native packet sizes of a framed PCM range (the grouping framecrc applies), so the muxer knows each packet's size before its bytes. |

The codecs are the 20 PCM encodings of the backend. Their stream tags are the muxer's `ff_nut_codec_tags` lookup: `ff_nut_audio_tags` (`PSD\x10`, `\x10DSP`, `PFD `…), except A-law and mu-law, which `ff_codec_wav_tags` maps to `0x0006` and `0x0007` because it is searched before `ff_nut_audio_extra_tags`.

## Mux

- **Header.** The ID string (`strlen` stops at the embedded NUL, then one zero byte), the main header (version 3, or 4 with minor version 1 and the flags when `-syncpoints` is nonzero), one stream header and the info packets are written as `nut_write_header` does. The time base is `1/sample_rate`, `msb_pts_shift` is 7 up to 1000 Hz and 14 above, and `max_pts_distance` is the sample rate.
- **Frame codes.** `build_frame_code` for one audio stream: `av_get_audio_frame_duration2(par, 0)` is 0 for PCM, so `frame_size` is 1, and `frame_bytes` is the block align. `write_mainheader` run-length codes the table, resetting `tmp_size` on every row as natively. Block aligns past the 16-bit `size_mul` are refused.
- **Info packets.** The global packet carries `encoder=Lavf63.1.102` unless the output is bitexact (`-bitexact` or `-fflags +bitexact`). The stream packet carries the stream's `encoder` tag: `Lavc63.1.102 <codec>` when encoding, `Lavc <codec>` when bitexact, and on stream copy the input stream's tag, because fftools copies input stream metadata and `set_encoder_id` does not overwrite it. A raw or WAV input has no tag, so stream copy then writes no stream info packet. The backend passes the tag in `ContainerOutputStream.streamEncoder`, and the NUT demuxer exports it as `ContainerStreamInfo.streamEncoder`.
- **Packets.** Each native packet (the backend's framing, regrouped by `nativePcmPacketSizes`; unframed `asetpts` output keeps its own packets) goes through `nut_write_packet`. That covers the syncpoint decision (first keyframe, or `size + 30 + position >= last syncpoint + 32767`), the back pointer from the last index entry, `coded_pts` with `ff_lsb2full`, the best elision header, the 256-code search with its length estimate, and the frame header with a checksum past `2*max_distance` bytes or `max_pts_distance` ticks. As natively, the coded frame code 1 can win by estimating an elided header that it then does not elide. The payload is streamed: only its first four bytes are read ahead.
- **Index.** `write_index` and `nut_write_trailer`: max pts, syncpoint positions divided by 16, and the keyframe run lengths. Native records each syncpoint's first keyframe one slot late (`keyframe_pts[sp_count]` after `ff_nut_add_sp` incremented the count), so the index never names the last syncpoint, and the port keeps that. The trailing size field is `8 + payload + varint length + 4*(payload > 4096)`.
- **Options.**
  - `-syncpoints` is parsed as an `AV_OPT_TYPE_FLAGS` value: `[+-]` runs of `default`, `none`, `timestamped`, `max`, `min`, `all` and decimal integers. A bare unknown identifier fails with exit 234 (`Unable to parse "syncpoints" option value ...`). Expressions, `PI`/`E`-style constants and integers past `INT_MAX` are refused with exit 1.
  - Any nonzero value needs version 4. Without `-f_strict experimental` (or `-strict experimental`/`-2`) the output fails with exit 88 (`The additional syncpoint modes require version 4...`), as natively. `none` then writes only the first syncpoint.
  - `timestamped` (broadcast, which records the wallclock) and negative flags are refused with exit 1.
  - `-write_index` follows `set_string_bool`: `true/y/yes/enable/enabled/on`, `false/n/no/disable/disabled/off`, or a whole integer 0 or 1. Anything else fails with exit 234.
- **Refusals before output.** Native's default codec for `-f nut` is mp2. The mp2 encoder exists in this repository, but this NUT muxer maps only PCM tags, so a command without `-c:a` is refused by the backend (`mux.nativeDefaultCodec`: `NUT default audio codec mp2 is not implemented`) before any input is opened. Only the finite PCM backend plans the stream `encoder` tag (`ContainerOutputStream.streamEncoder`); NUT output from filter-graph, concat and audio-source paths leaves it absent and is refused in `validate` before any output. Negative packet timestamps (native `Negative pts not supported`) and non-increasing timestamps abort the output. The position where native would repeat the headers (2^44 bytes) is refused.

## Demux

- **Detection.** The head is `nut/`, and `probeNut` requires the whole ID string followed by the main startcode at byte 25, with precedence 110. Native also accepts a main startcode anywhere in the probe buffer. That form, and `-f nut` input without the ID string prefix, are refused.
- **Headers.** `decode_main_header` and `decode_stream_header` run with their checks, and their native `INVALIDDATA` failures exit 183. This includes checksums, counts, time bases and elision headers. Only one audio stream with one `1/sample_rate` time base, a PCM tag, no extradata and no decode delay is implemented. The following are refused with exit 1: versions outside 2..4 and unknown classes (native `ENOSYS`, whose status is platform-specific), video, subtitle and data streams, several streams, other codec tags (including native's default mp2 output) and broadcast files.
- **Info packets.** Info packets up to the first syncpoint are parsed with `get_str`'s buffer limits. The global `encoder` tag is ignored, because the output replaces it. The stream `encoder` tag is kept for stream copy to NUT. Any other tag, disposition or `r_frame_rate` sets `info.metadata`, so muxers that write tags refuse the input. Chapters and mid-stream info or header packets are refused. A header-only file (native output for zero samples) fails with `EOF before video frames` and exit 183, as natively.
- **Index.** `find_and_decode_index` reads the size at `filesize - 12`. An index that native would fail to decode is ignored, as natively. The entries (`16 * position`, keyframe pts) are resolved to the syncpoint that `read_seek`'s forward startcode search lands on, and they are used only when they match the scanned syncpoints.
- **Frames.** `nut_read_packet` and `decode_frame_header` run over the whole file once when it opens. This covers syncpoints (`ff_nut_reset_ts`), the `max_distance` damage check, coded flags, lsb timestamps, size, match time, header index, reserved fields and the size-4096 elision reset. The frame checksum is skipped, not verified, as natively. Packets must be keyframes of whole sample frames with gapless timestamps from 0 and one duration (the last may be shorter). That duration is the demuxer's `packetSpan`. Anything else is refused, because the PCM path cannot reproduce it: damaged data that native would resync past, side data, nonzero start, gaps and varying packet sizes.
- **Reads and seeking.** `packets(start)` begins at the index entry with the largest timestamp at or before `start` (`av_index_search_timestamp` backward), or at the first syncpoint. It parses forward, restores elided header bytes and yields exact sample positions in pieces of at most the packet budget.
- **Input `-ss`.** Native seeks to a syncpoint, and decoding then trims the packet that holds the target. The decoded output therefore starts with the rest of that packet. The descriptor sets `demux.packetSeek`, and `pcmTimeRange` then computes the first packet as `span - (start % span)` (before, input seeks were exact-sample for every format). The following are refused:
  - stream copy with input `-ss`: native copies from the syncpoint with negative timestamps;
  - input `-ss` with a reframing, clocked, retiming, padding or resampling chain;
  - input `-ss` on a `syncpoints none` file: native fails to seek ("could not seek to position") and then drops more than the trim.

## Backend contract additions

All of these are optional, and no other format sets them:

- `ContainerStreamInfo.streamEncoder`;
- `ContainerOutputStream.streamEncoder`;
- `ContainerDemuxer.packetSeek`;
- `ContainerMuxer.nativeDefaultCodec`;
- a `packetAlignedSeek` argument to `pcmTimeRange`;
- the `timestamped` retimed output mode. `asetpts` output to NUT keeps the first frame's timestamp, shifted to zero when negative: the muxer sets `avoid_negative_ts` to make_non_negative.

The CLI parser accepts `-syncpoints`, `-write_index`, `-f_strict` and `-strict`. Every other muxer refuses them as unsupported output options.

## Evidence

All comparisons ran against the pinned darwin-arm64 reference (`.build/reference/ffmpeg`) at test time.

- `tests/differential/nut.test.ts` (5 tests):
  - **Mux.** 480 files are compared byte for byte: all 20 PCM codecs × 1, 2 and 6 channels × 0, 1, 67 and 4097 frames, with rates rotating through 8000, 44100, 96000 and 1000 Hz, with and without `-bitexact`.
  - **Layout.** 72 more byte-exact files. The 22 cases each run with `-f nut` and with the `.nut` extension:
    - 160 kB inputs with several syncpoints and an index;
    - 8-channel s32 at 96 kHz, where every 256 kB frame is checksummed and starts a syncpoint;
    - 100 Hz and 1001 Hz rates;
    - stream copy;
    - f32 to s16 under `-cpuflags 0`;
    - payloads that begin with the MPEG-4 VOP, MP3 and start-code elision headers;
    - `volume`, resampling, stereo to mono, output `-ss`/`-t` with encoding and with copy, input `-ss`/`-t`, `-frames:a`, `asetpts=PTS+800` and `apad`.

    Fourteen option sets run on two inputs: `-syncpoints none` under `-f_strict`/`-strict experimental`, `-write_index 0/false/on`, flag arithmetic (`+none`, `none-none`, `none+default`, `4`) and explicit defaults.
  - **Demux.** Native files are read in nine variants: s16, s24be, u8 mono, f32, A-law, `syncpoints none`, `write_index 0`, an elided VOP payload and 6-channel s32. Each is checked through 17 profiles, auto-detected and with `-f nut`, for 298 byte-exact outputs. The profiles are:
    - framecrc with copy and with decoding;
    - NUT with copy (which carries the stream encoder tag) and with re-encoding;
    - WAV, s16le and AIFF;
    - input `-ss` at 0.064, 0.3, 0.9, 1.337 and 2.5 s, alone or with `-t`, `-frames:a` or `volume`;
    - output `-ss`/`-t` with copy and with decoding;
    - `-frames:a` with copy;
    - `-guess_layout_max 0`.

    Four more outputs run without `-bitexact`. The index has exactly `syncpoints - 1` entries, and the seeking profiles start from it. The ten input-seek profiles of the `syncpoints none` file are checked as refusals.
  - **Refusals.** Native statuses are matched: 88 for version 4 without experimental, 234 for bad `-syncpoints` and `-write_index` values, and 183 for the header-only file. The explicit refusals are the default mp2 codec, broadcast syncpoints, a FLAC codec, native mp2, rawvideo and two-stream NUT inputs, and input seeks with copy or with padding chains. None of them creates an output.
  - **CLI launcher.** Five `tools/cli/run.mjs` runs (mux, options, input seek, copy remux, trimmed WAV) are byte-identical to native.
- `tests/unit/nut.test.ts` (8 tests) checks the module against an independent restatement: byte-at-a-time varints, a bitwise CRC and hand-derived frame-code rows. It covers:
  - the header packets for four codec, channel and rate profiles and for version 4;
  - a complete two-packet file with its syncpoint, frames and index;
  - the coded-frame-code elision quirk;
  - demux round trips with mid-file starts, small packet budgets, 3-byte sample frames and restored elided headers;
  - forged damaged, video, unknown-tag, extradata and time-base headers, metadata flags and chapters;
  - option parsing and exit statuses;
  - `nativePcmPacketSizes` against framecrc's rows for spans, first packets, sections and schedules;
  - abort-once and cancellation;
  - the descriptor, the packet-aligned `pcmTimeRange`, and the backend's default-codec refusal.

## Unsupported

- **Video streams.** NUT rawvideo mux and demux would need the raw video output and input paths, not the PCM container registry.
- **FLAC.** FLAC runs on its own WASM paths and cannot go into or out of NUT.
- **Other codecs.** mp2, ffv1, mpeg4 and other non-PCM codecs are not muxed or demuxed by this NUT port (NUT_PCM_TAGS only), even where the repository has an encoder or decoder for them.
- **Several streams, chapters, subtitles and data streams.**
- **Metadata.** Nothing carries tags to a muxer, so no metadata is written beyond the encoder tags.
- **framemd5.** The demux comparisons use framecrc only.
- **Damaged input.** Native resyncs past it; this module refuses it. A damaged info packet before the first syncpoint (checksum mismatch, bad `stream_id_plus1`, overrun or bad packet-header checksum) is refused with exit 1, because `nut_read_header` ignores `decode_info_header`'s result: native logs it and keeps demuxing.
- **Broadcast syncpoints.**
- **Not run:** non-seekable or pipe output, Workers and R2 runs, and the Linux reference.
