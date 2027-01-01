# FLV muxer and demuxer (`-f flv`, `.flv`)

A port of the pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavformat/flvenc.c` and `libavformat/flvdec.c` for classic (non-enhanced) FLV: one H.264 video stream and one AAC, MP3, `pcm_s16le` or `pcm_u8` audio stream. Files are written by stream copy from MP4/MOV, MP3 and FLV inputs and by the PCM backend (copy or PCM encoding from WAV/raw PCM). FLV input is listed with framecrc/framemd5, remuxed into FLV and its AAC/MP3 audio decoded to PCM outputs. Output files and listings are byte-identical to the pinned darwin-arm64 reference. Capabilities: `muxer.flv`, `demuxer.flv` (both `partial`).

Provenance: `packages/containers/NOTICE-FLV`, `packages/avformat/NOTICE-FLV-MUXER` and `packages/avformat/NOTICE-FLV-INPUT`.

## Code

| File | Role |
|---|---|
| `packages/containers/src/flv/mux.ts` | `FlvMuxer`: header, onMetaData, sequence headers, the multichannel configuration tag, packet tags, end-of-sequence tags. No I/O; a measuring pass (`final: null`, packet sizes only) gives the duration and file size the trailer backfills, because outputs are written sequentially. |
| `packages/containers/src/flv/pcm.ts` | The registry's `flv` descriptor: `pcm_s16le`/`pcm_u8` streams of the PCM backend (native default `adpcm_swf` refused), timed in 1/1000. |
| `packages/containers/src/flv/demux.ts` | `demuxFlv`: probe, header, onMetaData (AMF0), stream creation and the tag walk over the whole file in memory. |
| `packages/avformat/src/flv-output.ts` | Output detection, `-flvflags`, the metadata the muxer receives, the stream-copy clock, the interleaver and the MP4/MP3 routes; `writeFlv` runs the two passes. |
| `packages/avformat/src/flv-input.ts` | The demux.c layer (parsers, durations, start times), stream selection, framecrc/framemd5, FLV remux and MP3 decoding; AAC decoding goes through `executeAacFlvDecode` in `aac-decode.ts`. |

## Muxing

- **Format.** `-f flv` or a `.flv` output (case-insensitive). The `flv` registry descriptor gives the same name and extension to the PCM path.
- **flvflags.** `no_sequence_end` (no AVC end-of-sequence tag), `no_metadata` (no onMetaData tag, no backfill) and `no_duration_filesize` (no duration/filesize entries), combined with `+`/`-` as `av_opt_set` parses flag constants. `add_keyframe_index` (the keyframe index and `shift_data`) and `aac_seq_header_detect` are refused.
- **Header.** `FLV`, version 1, the audio/video flags, offset 9, PreviousTagSize0.
- **onMetaData** (`write_metadata` at timestamp 0): `duration` (flv->duration / 1000.0), then for video `width`, `height` (the H.264 decoder's cropped SPS dimensions), `videodatarate` (codecpar bit rate / 1024.0), `framerate` (`av_q2d(avg_frame_rate)` when both terms are set) and `videocodecid` 7, for audio `audiodatarate`, `audiosamplerate`, `audiosamplesize` (8 for `pcm_u8`, else 16), `stereo` (two channels) and `audiocodecid` (the FLV codec tag: AAC 10, MP3 2, `pcm_s16le` 3, `pcm_u8` 0), then the global metadata as strings except the reserved keys (`duration`, `width`, ..., `hasKeyframes`), then `filesize` (the final `avio_tell`). The count field includes `framerate` and the metadata strings.
- **Metadata.** The CLI copies the input's global metadata, removes `creation_time`, `company_name`, `product_name` and `product_version`, and `mux.c` sets `encoder` to `Lavf63.1.102` (or removes it under `-bitexact`/`-fflags +bitexact`), with `av_dict_set`'s swap-with-last order. MP4 gives `major_brand`, `minor_version`, `compatible_brands` and a udta encoder string (other udta items are refused), MP3 its ID3 dictionary, FLV its onMetaData strings, WAV/raw PCM nothing but the software tag.
- **Sequence headers.** H.264: `0x17 0 0 0 0` + the avcC record (Annex B extradata and records of 6 bytes or less are refused). AAC: `0xaf 0` + the AudioSpecificConfig (AAC without one is refused). A native-order AAC layout other than mono/stereo adds the enhanced `AudioPacketTypeMultichannelConfig` tag (`mp4a`, order 1, channel count, the FLV channel mask).
- **Packets.** Video: frame type (key/inter from the packet flag) | 7, AVC NALU type 1 and the 24-bit composition time. AAC: `0xaf 1`. MP3/PCM: the `get_audio_flags` byte (48 kHz MP3 uses the 44.1 kHz code; 16/8/5.5 kHz PCM use the special code). The timestamp is the unsigned DTS; a DTS below the first packet's fails with "Packets are not in the proper order with respect to DTS"; an ADTS-looking first AAC packet fails and later ones warn; tags of 16 MiB or more fail. `flv->duration` is the largest pts + delay + duration.
- **Trailer.** One AVC end-of-sequence tag per H.264 stream at its last timestamp.
- **Failures.** A sample rate `get_audio_flags` rejects logs "FLV does not support sample rate N, choose from (44100, 22050, 11025)" and "Audio codec X not compatible with flv", then "Could not write header (incorrect codec parameters ?): Function not implemented" with exit status 178, before any output.

### Timing (mux.c and the CLI)

Packets are selected like `map_auto_video`/`map_auto_audio` (or `-map`), copied from the first key packet (`of_streamcopy`), rescaled into 1/1000 by `mux_fixup_ts` (`av_rescale_delta` for audio, `av_packet_rescale_ts` for video, the AVFMT_TS_NONSTRICT repair that keeps a repeated DTS), interleaved by `ff_interleave_packet_per_dts` (insertion after the stream's last buffered packet keeps equal DTS values in order; the 10 s `max_interleave_delta` flush), shifted by `handle_avoid_negative_ts` (MAKE_NON_NEGATIVE) and given `guess_pkt_duration` durations when they have none.

## Demuxing

- **Detection.** `flv_probe`: `FLV`, version below 5, a zero byte at 5 and a data offset above 8 with offset + 100 inside the 2048-byte probe buffer (score 100), or `-f flv`. A `NGINX RTMP` signature selects `live_flv`, which is refused like `-f live_flv`.
- **onMetaData.** `amf_parse_object`: depth-1 numbers set the duration, `videodatarate`/`audiodatarate` (the codecpar bit rates of streams created afterwards) and `framerate` (`av_d2q(framerate, 1000)`, the video stream's `avg_frame_rate`). Numbers (`%.f`, half to even), booleans (`true`/`false`) and strings at any depth, except the consumed keys, go to `s->metadata`. AMF dates, strings of 1024 bytes or more and the encoder/metadatacreator values with broken tag sizes are refused.
- **Tags.** Streams are created in tag order (the sequence header creates its stream). H.264 (codec id 7), AAC, MP3 and PCM/PCM_LE (u8 or s16le on a little-endian host) are ported; other codecs, enhanced tags (except AAC's multichannel configuration), codec or parameter changes, repeated sequence headers, script-data subtitle and data streams, truncated tags and previous-tag-size mismatches (resynchronisation) are refused. Empty tags, video info/command frames and AVC end-of-sequence tags produce no packet. The composition time is sign-extended (a negative one warns once); one beyond 15 minutes is refused.
- **Multichannel tag.** The tag returns an empty packet for stream index 0. On an audio-only AAC file it is that stream's first find_stream_info frame, so the AAC decoder never decodes: the stream keeps the flags' sample rate, the tag's layout and frame size 0 (no packet durations). On a video stream 0 it dies in the h264 parser.
- **demux.c.** H.264 packets go through the h264 parser (`key_frame`) and get the duration `compute_frame_duration` gives the parser's codec frame rate (the SPS VUI timing reduced as `h264_parser.c` does, doubled `time_scale` for x264 builds before 44, `repeat_pict` 1). Without VUI timing a file entirely inside `find_stream_info`'s read window (below 4 MB and 4 s per stream) has no packet durations and `guess_pkt_duration` uses the onMetaData framerate; other files (durations from `ff_rfps_calculate`) and files without a framerate are refused. In-band parameter sets must equal the avcC ones. MP3 goes through the mpegaudio parser (its ParseContext state starts at 0 as `av_parser_init` leaves it). AAC durations come from the decoder's frame size after the first decode, PCM durations from the packet size. `st->start_time` is each stream's first pts and `ic->start_time` their minimum (the CLI's `ts_offset`). Streams must start within the first 4 MB and 4 s so that `find_stream_info` surely sees them.

## Routes

| Input | Output | Notes |
|---|---|---|
| MP4/MOV (declared `mp4`/`mov`/`m4a` or ftyp first) | FLV, `-c copy` | H.264 (avc1/avc3, h264 parser key flags, SPS dimensions, stts frame rate, `mov_build_index` bit rate) and AAC (first frame decoded for the sample rate and layout; SBR/PS refused). |
| MP3 | FLV, `-c copy` | Layer III only (MP2/MP1 refused); the bit rate the mp3 demuxer reports (VBR without a Xing/VBRI size refused); ID3 metadata. |
| WAV, raw PCM | FLV (registry) | `pcm_s16le`/`pcm_u8` copy or encoding, mono or stereo. |
| FLV | framecrc/framemd5, `-c copy` | With `#extradata`, the decoder-reported parameters and the CLI's timestamps. |
| FLV | FLV, `-c copy` | Needs the onMetaData framerate for video; MP3 takes the onMetaData audiodatarate (else a CBR rate). |
| FLV | WAV/AIFF/AU/raw PCM | AAC (aac decoder) and MP3 (mp3float). WAV with a fact chunk (non-PCM codec tags), framecrc/framemd5 of decoded audio and PCM decoding are refused: their timestamps come from `audio_ts_process`. |

MP4 and MPEG-TS output of FLV input, H.264 decoding, encoding, input time selection and ffprobe are refused before any output.

## Tests

- `tests/unit/flv.test.ts`: the muxer against a naive whole-file restatement on 300 generated stream sets (codecs, rates, layouts, flags, metadata), `get_audio_flags`, the muxer errors, the demuxer on naively built files (packets, metadata, refusals), `%.f`, `av_d2q`, the probes, the interleaver against a packet-by-packet simulation, the copy clock, the H.264 frame durations, `-flvflags` and the metadata order.
- `tests/differential/flv.test.ts` runs the pinned reference at test time: 257 byte-identical commands — the 26 frozen H.264 MP4 inputs, H.264+AAC at 10 rates (with audio-only and video-only outputs), multichannel and long/outlasting files, the 26 AAC and all MP3 fixtures (non-FLV rates fail like Native with the same messages and status), WAV/raw PCM at six rates, command spellings, flvflags and bitexact; FLV inputs listed (framecrc/framemd5), remuxed and decoded; refusals before output; the Node CLI launcher; the timed backend refusal.
