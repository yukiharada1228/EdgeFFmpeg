# WebM muxer (`-f webm`, `.webm`)

The webm muxer is the `MODE_WEBM` side of pinned FFmpeg 9.0.2 `libavformat/matroskaenc.c`
(`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). It shares the Matroska port in `packages/containers/src/matroska/mux.ts`
(`muxMatroska` with `webm: true`). It writes byte-identical files to the pinned reference for `-bitexact` runs of three
stream copy routes. Provenance is in `packages/containers/NOTICE-WEBM` and `packages/avformat/NOTICE-WEBM`.

## Routes

| Input | Command shape | Track | Module |
|---|---|---|---|
| Ogg (`-f ogg` or `ogg_probe`) with Opus or Vorbis | `-c copy` | `A_OPUS` (OpusHead CodecPrivate, CodecDelay, SeekPreRoll) or `A_VORBIS` (Xiph-laced headers) | `ogg-input.ts`, `webm-output.ts` |
| WebVTT, SRT, ASS (the text subtitle route) | no `-c` or `-c:s webvtt` (the webvtt encoder), or `-c copy` of WebVTT | `D_WEBVTT/SUBTITLES`, TrackType 17 | `subtitle-output.ts` |
| Matroska/WebM (`-f matroska`/`webm` or `matroska_probe` 100) with VP8, VP9, Opus | `-c copy` | `V_VP8`, `V_VP9`, `A_OPUS` | `matroska-webm.ts`, `matroska-webm-stream.ts` |

The output format is `-f webm`, or a `.webm` path without `-f`, as `av_guess_format` picks. The same Ogg Opus/Vorbis
copy also goes to the matroska muxer (`.mkv`, with CRC32 and DocTypeVersion 4).

## What the webm mode changes

- The EBML DocType is `webm`. DocTypeVersion is 2, or 4 when a stream is Opus or when `stereo_mode`/`alpha_mode`
  metadata is present (global or per stream). DocTypeReadVersion stays 2.
- `mkv_init` forces `write_crc` to 0, so no level-1 element has a CRC32 or the 6-byte Void reserved for it. `-write_crc32`
  is not accepted.
- `mkv_write_track`:
  - takes the codec ID from `ff_webm_codec_tags`;
  - for WebVTT, uses `D_WEBVTT/SUBTITLES` (TrackType 17) and writes no CodecPrivate. The CAPTIONS, DESCRIPTIONS and METADATA kinds (TrackType 33) follow the stream disposition, which only the webvtt demuxer's `-kind` option sets. That option is refused, so the track type is a `MatroskaTrack` field the subtitle route sets to 17;
  - for any other codec, fails with `Only VP8 or VP9 or AV1 video and Vorbis or Opus audio and WebVTT subtitles are supported for WebM.`
- `mkv_write_track_video`:
  - writes no DisplayUnit 4 without a sample aspect ratio;
  - with one, writes the display size in pixels (`DisplayWidth = av_rescale(width, sar)`, `DisplayHeight = height`) and no DisplayUnit.
- Attachments, chapters' EditionFlagDefault and SegmentUID are not written. The port has no attachments or chapters, and
  bitexact runs never write SegmentUID.

## Codec details shared with Matroska

- Opus:
  - CodecDelay is `av_rescale_q(initial_padding, 1/sample_rate, 1/1000000000)`, and SeekPreRoll is 80000000.
  - The track `ts_offset` (the padding in milliseconds) is added to every block timestamp, and `lowest_ts_allowed = -ts_offset` feeds `avoid_negative_ts`.
  - There is no DefaultDuration, because the stream has no frame size.
  - A block gets a BlockDuration when its duration differs from `parse_opus_packet_duration` (TOC samples rescaled to 1/1000).
  - BitDepth is 32, from the fltp sample format the decoder reports.
- `AV_PKT_DATA_SKIP_SAMPLES` end trims (AV_RL32 at offset 4) become DiscardPadding in nanoseconds. They come from the Ogg demuxer, or from matroskadec.c's DiscardPadding.
- Vorbis: CodecPrivate is `put_xiph_codecpriv` over `avpriv_split_xiph_headers`, accepting both extradata forms. There is no DefaultDuration.
- Subtitles:
  - Every block is a key frame.
  - WebVTT is forced into a BlockGroup with its BlockDuration.
  - The block body is `webm_reformat_vtt`: the identifier, a newline, the settings, a newline, then the cue text.
  - Each cue gets a CuePoint entry with CueDuration. Entries sharing a timestamp are not merged per track.
- `-cluster_size_limit` (int, -1 to INT_MAX) and `-cluster_time_limit` (int64, -1 to INT64_MAX):
  - Decimal values replace the 5 MiB and 5000 ms seekable defaults.
  - Out-of-range values fail like `av_opt_set`: `Value -5.000000 for parameter 'cluster_size_limit' out of range [-1 - 2.14748e+09]`, `Error setting option ...`, then `Could not write header (incorrect codec parameters ?): Result too large`, exit 222.
  - `-live` and `-dash` accept 0 and its boolean names (`false`, `no`, `off`, ...).

## Stream parameters of the Matroska/WebM copy route

- VP8/VP9 key flags come from `vp8_parser`/`vp9_parser`, because `demux.c` does not carry the container flag through `parse_packet`. Durations come from DefaultDuration.
- `avg_frame_rate` is `av_reduce(1e9, DefaultDuration, 30000)`, and the output DefaultDuration is its inverse.
- VP8 field order is progressive (the parser fills it).
- VP9 field order is progressive only with FlagInterlaced 2. CodecPrivate is dropped.
- VP9 colour: `find_stream_info` decodes the first VP9 packet, and `read_colorspace_details` sets MatrixCoefficients and Range. An RGB profile 1 stream gives matrix 0 and full range. VP8 is not decoded there.
- Opus tracks:
  - initial padding is `av_rescale_q(CodecDelay, 1/1e9, 1/48000)`, and the block timestamps are reduced by the delay in the track time base;
  - the stream `start_time` adds the skip samples (`update_initial_timestamps`), so the CLI's `ts_offset` does not shift the copy;
  - blocks without a duration take the Opus parser's TOC duration, rounded down.
- The `vp9_superframe` bitstream filter passes superframes and visible frames through.
- Metadata and dispositions:
  - Track tags and the global tags are copied (`encoder` and `encoder-*` are removed under bitexact).
  - `language` becomes TrackLanguage and `title` becomes TrackName.
  - FlagDefault is kept.

## Default codecs

With no `-c`, the webm muxer's defaults in this build are vp8 and vorbis (`CONFIG_LIBVPX_VP9_ENCODER` and
`CONFIG_LIBOPUS_ENCODER` are 0) and webvtt. The subtitle route encodes with the webvtt encoder, like Native. Audio and
video inputs would need the vp8 or vorbis encoders, which are not ported, so those requests are refused by name.

Each output stream takes the last codec option whose stream specifier names it (`opt_match_per_stream`: `-c`, `-c:v`,
`-c:a:0`, the output index `-c:1`, `-vcodec`/`-acodec`/`-scodec`). A stream that no option names goes to the default
encoder, so `-c:v copy` alone does not copy an audio stream: Native then fails in the vorbis encoder (exit 88) or the
vp8 encoder selection (exit 8), and for `.mkv` output of Ogg input encodes AC-3. Edge refuses those requests before any
output, on the Matroska/WebM, Ogg and FLAC/PCM routes, instead of copying the stream or claiming the WebM codec failure.
An option for a stream type the output lacks is unused, as in Native (`-i vp8.webm -c:v copy -c:a vorbis` copies).

## Native failures reproduced

Native's codec failure is reproduced with the same two diagnostics and exit status 234, with no output file left, for
these streams:

- MP4 `-c copy` (H.264/AAC);
- FLAC copy or `-c:a flac`;
- WAV/AIFF/AU copy or `-c:a pcm_*`;
- Ogg FLAC copy;
- Matroska PCM/H.264/FLAC/rawvideo copy;
- SRT/ASS copy, and `-c:s ass|srt|subrip`.

Native leaves an empty file in these cases; Edge writes nothing.

## Refused (before any output is created)

- Runs without `-bitexact` or `-fflags +bitexact`. Native TrackUIDs are random otherwise.
- `-live 1` (the unseekable layout) and `-dash 1` (DASH clusters and track numbers).
- Non-decimal option values (av_expr expressions, SI suffixes).
- The matroska/webm muxer options on any output other than WebM.
- Stream copy from other inputs, encoding (no `-c`, or any encoder but webvtt, including streams no `-c` option names, e.g. the audio of `-c:v copy`), and `-frames`, `-ss`, `-t` on the Ogg and Matroska copy routes.
- Matroska/WebM input:
  - Vorbis or AV1 tracks, subtitle tracks, several streams of one type, FlagForced;
  - VP8 with a Colour element, VP9 Colour children other than MatrixCoefficients/Range;
  - video without DefaultDuration;
  - Opus that is not 48 kHz mapping family 0, or whose first packet carries both the CodecDelay skip and a DiscardPadding;
  - lone invisible VP9 frames, which `vp9_superframe` would merge;
  - DiscardPadding on tracks other than Opus;
  - header stripping.
- WebVTT packets without timestamps.

## Known differences and limits

- Native cannot read back some of its own WebVTT files with very small `-cluster_size_limit` values. Edge writes the same bytes, and the differential test compares the Native read-back status too.
- The whole output is held in memory until the trailer (a quarter of `maxResidentBytes`), as for Matroska.

## Evidence

- `tests/unit/webm-mux.test.ts` covers:
  - an independent naive restatement of the WebM layout (no CRC32, DocTypeVersion, Opus CodecDelay/TOC BlockDuration/DiscardPadding, WebVTT BlockGroups and CueDuration, VP9 display size and colour), compared byte for byte over randomized tracks;
  - the TOC table, the Xiph CodecPrivate, the VP8/VP9 parser and decoder fields, the superframe rule, and the option parsing;
  - the committed Native recordings in `tests/fixtures/webm/native`;
  - Native's codec failure, refusals without opening the output, and cancellation.
- `tests/differential/webm-mux.test.ts` runs the pinned reference at test time and compares whole files and their framemd5 read-back (299 commands). It covers:
  - Ogg Opus/Vorbis (fixtures and generated files, Opus frame sizes by `opus_delay`) into webm, `-f webm` and mkv;
  - the cluster and live/dash options, and the out-of-range failures;
  - WebVTT/SRT/ASS fixtures with copy, encoding and the input/output time options, plus 40 generated WebVTT files;
  - the Matroska/WebM fixtures (VP8, VP8 with SAR, VP9 yuv420p/RGB, VP9+Opus, trimmed Opus, Native-encoded Opus, tagged files, Matroska DocType inputs) with maps, `-vn`/`-an` and the cluster options;
  - Native's codec failures for FLAC, WAV, MP4, Ogg FLAC, Matroska PCM and SRT/ASS;
  - per-stream codec options: `-c:v`/`-c:a`/`-c:s`/`-acodec` copy alone refused where Native fails (exit 88/8) or encodes AC-3, and the specifier forms that name every stream compared byte for byte;
  - refusals, and the Node CLI launcher.
