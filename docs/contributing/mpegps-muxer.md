# MPEG program stream muxers (mpeg, vob, dvd, svcd, vcd)

This ports the five program stream muxers of the pinned FFmpeg 9.0.2 `libavformat/mpegenc.c` (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`):

- `mpeg`: MPEG-1 system stream
- `vcd`: MPEG-1 with the VCD rules
- `vob`: MPEG-2 program stream
- `svcd`: `vob` with a padding-only first pack
- `dvd`: `vob` with DVD navigation packs

The output is byte-exact with the pinned darwin-arm64 Native ffmpeg for every route listed below.

Notice: `packages/avformat/NOTICE-MPEGPS`.

Capabilities, all `partial`: `muxer.mpeg`, `muxer.vob`, `muxer.dvd`, `muxer.svcd`, `muxer.vcd`. The program stream demuxer (`demuxer.mpeg`, `libavformat/mpeg.c`) is **not** ported. See [Not ported](#not-ported).

## Code

| File | Role |
|---|---|
| `packages/avformat/src/mpegps-mux.ts` | `MpegPsMuxer`, the literal port of `mpegenc.c`: `mpeg_mux_init`, `flush_packet`, `output_packet`, `remove_decoded_packets`, `mpeg_mux_write_packet` and `mpeg_mux_end`. It does no I/O. |
| `packages/avformat/src/mpegps-output.ts` | `mpegPsOutputFormat`, `writeMpegPs` and the settings. `mpegPsOutputFormat` is `av_guess_format`. `writeMpegPs` handles the header failure, `handle_avoid_negative_ts` on the first written packet, writing, draining and publication. The settings are `-packetsize`, `-muxrate` and `-preload`. |
| `packages/avformat/src/mpegps-copy.ts` | Stream copy from MPEG-TS and MP3/MP2 inputs. It passes an `MpegTsRoute` to the existing readers in `mpegts-output.ts`. |
| `packages/avformat/src/mpegps-audio.ts` | WAV → mp2/mp2fixed, alone or as the audio side of the video route. |
| `packages/avformat/src/mpeg-video-output.ts` | The mpeg1video/mpeg2video encoding route. It writes the program stream muxers, optionally with a second, WAV input, and adds `interleaveSorted`. |
| `packages/avformat/src/ac3-encode.ts` | WAV → ac3/ac3_fixed into the program stream muxers. |
| `packages/cli/src/index.ts` | Accepts `-packetsize`, `-muxrate`, `-preload`, `-muxdelay` and `-muxpreload`. The last two are refused by the routes. |

## Routing

`av_guess_format` chooses the muxer:

- `-f mpeg/vcd/vob/svcd/dvd` selects that muxer.
- `.mpg`/`.mpeg` selects `mpeg`.
- `.dvd` selects `dvd`.
- `.vob` selects **svcd**. Both `svcd` and `vob` list the extension, and `svcd` comes first in `muxer_list`, as Native prints (`Output #0, svcd`).

The default codecs are mpeg1video (`mpeg`, `vcd`) or mpeg2video (the others), plus mp2.

| Input | Route |
|---|---|
| `-f lavfi` video source or declared rawvideo | The mpeg1video/mpeg2video encoder with its usual options. |
| the same, plus a second input that is WAV | Video plus the mp2/mp2fixed-encoded WAV (pcm_s16le, mono/stereo, encoder rates). Default selection puts video first. Two explicit maps (`-map 0:v -map 1:a`, either order) are also accepted. |
| WAV alone | mp2/mp2fixed (the default) or `-c:a ac3/ac3_fixed`. |
| MPEG-TS (declared or probed) | `-c copy` of H.264 and MPEG audio. |
| MP3/MP2 files | `-c copy`. |

`-c copy` or `-c:a pcm_s16le` of WAV reaches `mpeg_mux_init` and fails like Native: `Unsupported audio codec. Must be one of mp1, mp2, mp3, 16-bit pcm_dvd, pcm_s16be, ac3 or dts.`, exit 234.

`-c:a pcm_dvd` of 16/24/32-bit WAV is muxed as DVD LPCM: stream id 0xa0, the LPCM sub-header and the `lpcm_align`
stuffing of `flush_packet`, the encoder's 3-byte header dropped by `mpeg_mux_write_packet`. Program streams whose only
elementary stream is pcm_dvd are demuxed and decoded back. See
[pcm_dvd, pcm_bluray and planar PCM](pcm-dvd-bluray-planar.md).

## Muxer

### Init

- Stream ids:
  - MPEG audio: 0xc0…
  - AC-3: 0x80… in private_stream_1
  - MPEG-1/2 video: 0xe0…
  - H.264: 0xe2…
- P-STD buffers:
  - audio: 4 KiB
  - video: 6 KiB + `buffer_size / 8` from the CPB properties, or 230 KiB with the "VBV buffer size not set" warning, clamped at 8191 KiB.
- Codec rate:
  - `max_bitrate` when CPB properties exist, otherwise `codecpar->bit_rate`.
  - 0 becomes `(1 << 21) * 400 / nb_streams`.
  - The mpeg1video/mpeg2video encoders always export CPB properties with `max_bitrate` 0, so they get the default rate.
  - The mp2 and AC-3 encoders export none: their `bit_rate` counts.
  - Stream copies use the probed `codecpar->bit_rate`, for example the MPEG audio header rate from the TS demuxer.
- `mux_rate = ceil((sum + sum / 20 + 10000) / 400)`, with the int32 arithmetic of C, or `ceil(muxrate / 400)` when `-muxrate` is given.
- Pack header frequency:
  - every pack for MPEG-2 and VCD
  - otherwise `2 * bitrate / packet_size / 8`
- System header frequency:
  - ×40 for MPEG-2
  - ×5 for MPEG-1
  - once per stream for VCD
- VCD padding bit rate: as written in C.

### Packing

- `flush_packet` is ported literally:
  - pack and system headers (the DVD-Video 18-byte form with the b9/b8/bd/bf bounds)
  - MPEG-1 stuffing and MPEG-2 PES headers (P-STD extension in a stream's first PES, the obligatory 0xff)
  - timestamps dropped when the payload cannot start a new access unit
  - padding packets for stuffing above 16 bytes, stuffing for padding of 7 bytes or less
  - the AC-3 frame count and first access unit pointer
- DVD:
  - A video key frame at least 0.4 s (36000 ticks) after the previous VOBU start aligns the next pack.
  - At the aligned pack, the muxer writes the system header, then the PCI (0x3d4) and DSI (0x3fa) private_stream_2 packets filled with zeros, then a new pack header at the next SCR.
  - Before the aligned pack, padding fills up to the I-frame.
- SVCD fills the first pack with padding. VCD does the same for the first pack of each stream, appends 20 zero bytes to audio packs, and writes zero padding sectors to reach 75 packs per second.
- `output_packet` is the buffer-model scheduler:
  - It waits while any stream has less than a pack of data, unless flushing.
  - It skips streams whose buffer lacks room for a pack, or whose next DTS is more than `max_delay` (63000 ticks) after the SCR.
  - The score is the free buffer space, with a bonus for streams whose decoder is starving.
  - Without a candidate, the SCR is bumped to the oldest undecoded DTS + 1, logging "packet too large…" when it was already past it.
  - At the end, "delay too large…" lifts the limits.
  - Each pack adds `packet_size * 90000 / (mux_rate * 50)` (truncated) to the SCR.
  - "buffer underflow" lines are reported as warnings, as Native logs them.
- Preload:
  - With a first DTS below the preload (0.5 s), or any first packet for `dvd`, the SCR starts at 0 and the preload grows by the negative DTS.
  - Otherwise the SCR starts at `dts - preload` and the preload becomes 0. This happens with TS copies whose first DTS is 1.4 s.
  - All PTS/DTS are then shifted by the preload.

### Muxing layer

- `avoid_negative_ts` resolves to make_non_negative: the first written packet's negative DTS offsets every stream. This covers B-frame encodes and the AC-3/mp2 priming.
- Stream copy uses the copy CLI path of `mpegts-output.ts`: selection, `ts_offset`, `of_streamcopy`, `mux_fixup_ts` with strict DTS and `interleaveByDts`. The program stream muxers, like mpegts, have neither `AVFMT_TS_NONSTRICT` nor `AVFMT_NOTIMESTAMPS`.
- Encoded video with WAV audio is interleaved by `interleaveSorted`, a merge by DTS, then stream index. That is what `ff_interleave_packet_per_dts` returns while every stream has a packet buffered. The scheduler keeps the two encoders within its tolerance, far below `max_interleave_delta`.

## Refusals and known differences

Refused before any output:

- `-muxdelay`, `-muxpreload`, `-max_interleave_delta`, `-avoid_negative_ts` and the other muxing options.
- `-packetsize`/`-muxrate`/`-preload` values that are not plain in-range decimal integers.
- Input time selection for copies.
- Encoding on the copy routes, including the default mp2/mpeg1video encoders for a TS input without `-c copy`.
- MP4/MOV and Matroska inputs. The mux rate would depend on mov.c's derived bit rate.
- Parser-averaged bit rates: an MP3 input whose bit rate the demuxer averages.
- AAC/AC-3 TS streams. The readers do not analyse them; Native fails with `Unsupported audio codec` for AAC.
- Subtitle and data streams (no dvdsub encoder or reader).
- AC-3 or `-t`/`-ss`/`-frames`/`-an`/`-vn` with the video + WAV route.
- WAV inputs other than 16-bit mono/stereo at the mp2 rates, because Native inserts converters.

Native failures reproduced with message and status, before any output:

- `Invalid packet size N` (exit 234)
- `Unsupported audio codec…` (exit 234)
- the mp2 bit rate error
- the video encoder-open failures

Native leaves a 0-byte file for these; the port writes nothing. `-packetsize 20` with `dvd` trips an assertion in Native (`fifo_data <= av_fifo_can_read`), and the port also fails, with an execution error.

## Not ported

The `mpegps` demuxer (`libavformat/mpeg.c`) is not ported: `-f mpeg` inputs, and `.mpg` files, which are not probed, are refused. Byte-exact stream copy out of program streams needs more than the pack/PES parsing:

- the generic demux layer for MPEG video: `libavcodec/mpegvideo_parser.c` frame splitting and its `repeat_pict`/`pict_type`/frame rate fields
- `compute_pkt_fields` for MPEG-1/2 reordering
- the `has_b_frames` and pixel format `avformat_find_stream_info` takes from the mpeg2video decoder
- the AC-3 parser

The MPEG-TS demux layer (`mpegts-input-demux.ts`) models all of this only for H.264 and MPEG audio.

## Tests

- `tests/unit/mpegps-muxer.test.ts`:
  - An independent program stream parser written from the standard's syntax reads the output of every format. It checks fixed-size packs, payload reassembly per stream, a non-decreasing SCR, mux_rate and system header fields against a restated `mpeg_mux_init` formula, P-STD fields, DVD navigation packs, SVCD/VCD first packs and VCD zero trails.
  - Each PES timestamp is checked against the first access unit that starts in it, plus the preload, over three preloads.
  - The AC-3 frame count and pointer are checked.
  - Also: the init refusals, `av_guess_format`, the settings parser, the copy preflight, and `interleaveSorted` against a naive sort.
- `tests/differential/mpegps-muxer.test.ts`, byte-exact against Native:
  - 15 encoded video commands over all five muxers
  - 31 stream copies (7 MPEG-TS fixtures × mpg/vob/dvd, 5 MP2/MP3 files × mpg/vob)
  - 17 WAV encodes (mp2, mp2fixed, ac3, ac3_fixed, 12 s streams)
  - 12 video + WAV commands, including the roadmap `-c:v mpeg2video -c:a mp2 out.mpg`, reversed maps, longer and shorter audio, vcd/svcd and a lavfi source
  - 18 `-packetsize`/`-muxrate`/`-preload` commands, including buffer underflow
  - 7 Native failures, 13 refusals and the Node CLI launcher
- `tests/differential/mpeg12-video-encoder.test.ts`: its former program stream refusals are now byte-exact comparisons.
