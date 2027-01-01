# Matroska demuxer (`-f matroska`, `.mkv` input)

A scoped port of pinned FFmpeg 9.0.2 `libavformat/matroskadec.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) with the EBML reader and the element IDs of `matroska.h`/`matroska.c`, plus the parts of `demux.c`, the parsers and the CLI that give Matroska packets their timestamps. It reads back what the [matroska muxer](matroska-mux.md) writes and the typical mkvmerge/ffmpeg layouts for H.264, PCM, FLAC and rawvideo tracks.

Notices: `packages/containers/NOTICE-MATROSKA-DEMUX` and `packages/avformat/NOTICE-MATROSKA-INPUT`. Capability: `demuxer.matroska` (`partial`).

## Code

| File | Role |
|---|---|
| `packages/containers/src/matroska/ebml.ts` | EBML numbers, element headers (unknown sizes), uint/sint/float/string readers, and a bounded one-window reader. |
| `packages/containers/src/matroska/demux.ts` | `matroskaProbeScore` (`matroska_probe`), `openMatroskaFile`: the EBML header checks, level-1 elements before the first Cluster plus SeekHead targets, Info, Tracks, Tags/Chapters/Attachments (read, not emitted), content encodings, and the frame index of every Cluster. |
| `packages/avformat/src/matroska-input.ts` | Detection and routing, the stream parameters the CLI sees, stream selection and `-c copy` to framecrc/framemd5. |
| `packages/avformat/src/matroska-input-timing.ts` | `compute_pkt_fields` and friends, the H.264/FLAC parser outputs, `ist_dts_update`, `of_streamcopy`, `mux_fixup_ts` and DTS interleaving. |
| `packages/avformat/src/matroska-input-decode.ts` | Decoding one stream through the existing backends over a virtual elementary input. |
| `packages/avformat/src/matroska-input-h264.ts` | H.264 decoding with the configured codec module (rawvideo/framecrc, passthrough timing). |
| `packages/avformat/src/ffprobe/matroska.ts` | ffprobe `-show_streams`/`-show_format` fields for Matroska audio files. |
| `packages/avformat/src/index.ts` | One routing line after the FLAC probe: a declared `-f matroska`/`webm` or an undeclared input with `matroska_probe` score 100. |

## Detection

`matroska_probe` runs on the first 2048 bytes: an EBML header whose (known-size) body lies within the buffer and contains `matroska` or `webm` scores 100 and is routed here; an EBML header without a known DocType scores 50 (Native's extension-level score) and is refused with "specify -f matroska". The FLAC, MP4, image-pipe and AVI probes look at other magics, so the order among them does not matter.

## Demuxing

- **EBML header.** `EBMLReadVersion` above 1, `EBMLMaxSizeLength` above 8, `EBMLMaxIDLength` above 4 or `DocTypeReadVersion` above 3 are refused (native: "not implemented"); an unknown DocType is refused (native only warns).
- **Segment.** The Segment must follow the header (no resynchronisation); an unknown size runs to the end of the file. Level-1 elements are parsed up to the first Cluster, then the SeekHead entries other than Cues and Clusters, as `matroska_execute_seekhead` does. Tags after the clusters count only when a SeekHead points to them. Several Info or Tracks elements, Tracks after the first Cluster and nested SeekHeads are refused.
- **Info.** `TimecodeScale` (0 is 1000000) gives the stream time base `TimecodeScale/1e9`; `Duration` gives the format duration (`duration * time_scale * 1000 / AV_TIME_BASE`, double truncated); `Title` and `MuxingApp` become the `title` and `encoder` metadata. `DateUTC` (creation_time) is refused.
- **Tracks.** The EbmlSyntax defaults apply (Language `eng`, FlagDefault 1, SamplingFrequency 8000, Channels 1). Tracks of unknown type, without CodecID, or with a CodecID that does not start with the type's letter are skipped as in `matroska_parse_tracks`. Codec IDs match `ff_mkv_codec_tags` by prefix; `A_PCM/INT/LIT` and `A_PCM/INT/BIG` follow BitDepth (8: `pcm_u8`, 24, 32), `A_PCM/FLOAT/IEEE` 64 is `pcm_f64le`.
- **Content encodings.** Header stripping (ContentCompAlgo 3) is restored in front of every frame (scope 1) and of CodecPrivate (scope 2). zlib and bzlib are disabled in the reference build, which then passes the compressed bytes through; they, lzo, encryption and combined encodings are refused.
- **Clusters.** `SimpleBlock` and `BlockGroup` (`Block`, `BlockDuration`, `ReferenceBlock` for the keyframe flag). The block timestamp is `Timecode + int16` when not negative; lace durations split `BlockDuration` or `DefaultDuration * laces / TimecodeScale` as `d*(n+1)/laces - d*n/laces`, and a lace after a zero duration has no timestamp. Xiph, fixed-size and EBML lacing follow `matroska_parse_laces` (including its errors). Unknown-size Clusters end at the next level-1 ID. Void, CRC-32, Position, PrevSize and unknown IDs are skipped. Blocks before the Timecode, BlockAdditions, a nonzero DiscardPadding and blocks for unknown track numbers (native resynchronises) are refused.
- **Metadata.** Global: `title`, `encoder`, then the Tags without a track/chapter/attachment target (TargetType becomes a `TYPE/` key prefix). Stream: `language` (unless `und`), `title` (Name), then the Tags targeting the TrackUID. `matroska_convert_tag` adds `-lang` suffixes for non-default tags, nests `PARENT/CHILD`, and `ff_mkv_metadata_conv` renames `LEAD_PERFORMER`/`PART_NUMBER` to `performer`/`track`, with `av_dict_set`'s swap-with-last replacement order.

## Packet timing (what `-c copy` writes)

- The demuxer gives PTS only. Audio and rawvideo are one-in-one-out: DTS = PTS; a lace without a timestamp gets the running `cur_dts` (`av_add_stable` with the frame duration). Missing durations come from `compute_frame_duration`: PCM frames from the packet size (`floor(samples * tb.den / (rate * tb.num))`), FLAC from the `flac_parser` complete-frame block size (`av_rescale_q_rnd(..., AV_ROUND_DOWN)`). Audio and rawvideo packets are always keyframes (`ff_is_intra_only`).
- **H.264** keyframes come from `h264_parser` (IDR, recovery point SEI, or an I slice with one reference), not from the Matroska flag. DTS come from the PTS reorder buffer with `has_b_frames`: 0 while the first packet is read, then the SPS `num_reorder_frames` once `find_stream_info` has decoded it. The first reorder-depth packets keep no DTS; when the first DTS appears, `update_dts_from_pts` refills the buffered packets. Without reordering the DTS stay unknown until 7 frames are decoded (DTS = PTS afterwards, and for the buffered packets); shorter streams keep them unknown. Unknown DTS get `ist_dts_update`'s estimate: `-video_delay / avg_frame_rate + first PTS`, then the packet durations.
- The CLI subtracts the format start time (the smallest stream start), drops video packets before the first keyframe, sets audio PTS = DTS, and `mux_fixup_ts` keeps DTS non-decreasing (`AVFMT_TS_NONSTRICT`). Several streams are interleaved by DTS with ties to the lower stream index.

## Routes

| Command | Streams | Outputs |
|---|---|---|
| `-c copy` (every codec option `copy`) | Every scoped codec; `-map 0`, `0:N`, `0:v`, `0:a`, `0:v:N`, `0:a:N` (optional `?`), `-vn`/`-an`, `map_auto_video`/`map_auto_audio` by default | `-f framecrc`, `-f framemd5`; `-frames`/`-frames:v`/`-frames:a` with one stream |
| decode, PCM track | One audio stream (selected as Native does) | PCM-path outputs whose bytes do not depend on packet boundaries (WAV, AIFF, AU, W64, IRCAM, SoX, raw PCM, hash, null) with `-c:a pcm_*`, `-ar`, `-ac`, `-sample_fmt` through the raw PCM path over the concatenated frames |
| decode, FLAC track | One audio stream | The FLAC decoder's outputs over a virtual `fLaC` stream (STREAMINFO, plus a Vorbis comment holding the Matroska channel mask when matroska_parse_flac took one) |
| decode, V_UNCOMPRESSED track | One video stream (I420, Y42B, Y800, NV12, NV21, RGBA) | The rawvideo backend (rawvideo, framecrc, yuv4mpegpipe, conversions and filters) over tight frames at `avg_frame_rate`; the stream sample aspect ratio is passed as `-aspect` |
| decode, H.264 track | One video stream, `-fps_mode passthrough` | `-f rawvideo`, `-f framecrc`, `-frames:v`; the decoder starts with `video_delay` |
| `ffprobe -show_streams -show_format` | Audio-only files (PCM, FLAC) | `matroska,webm` format, probe score 100, stream start from the first packet, PCM `get_bit_rate`, unspecified PCM layout, FLAC decoder layout |

## Refused before any output

- WebM DocType inputs and VP8/VP9/Opus tracks, except as `-c copy` into the webm muxer ([WebM muxer](webm-mux.md), which ports the vp8/vp9/opus parsers, the VP9 decoder colour, CodecDelay and DiscardPadding); AV1/Vorbis and every other codec, subtitle and metadata tracks, attachments.
- TrackTimecodeScale other than 1, CodecDelay/SeekPreRoll, MaxBlockAdditionID/BlockAdditionMapping, OutputSamplingFrequency, more than eight audio channels.
- Video pixel cropping, StereoMode, Projection, FlagInterlaced 1, AlphaMode, missing pixel dimensions; V_UNCOMPRESSED ColourSpace outside the six formats; H.264 without avcC, with several SPS, without VUI `bitstream_restriction_flag`, field coding, without DefaultDuration, or whose in-band SPS changes the reorder depth.
- Stream copy to other muxers, time options, mixed copy/encode, `-frames` with several copied streams, several mapped or decoded streams, `-filter_complex`.
- Decoding: `-ss`/`-t`/`-to`/`-itsoffset` (Native selects on Matroska milliseconds), audio filters and `-frames` on audio, decoded audio to framecrc/framemd5/framehash/streamhash and to Matroska, AVI and FLAC outputs (Native's PCM decoder emits one frame per Matroska block, so matroskaenc SimpleBlocks, avienc chunks and the flacenc block size follow it; the rewritten raw PCM input frames the audio differently), global metadata a tag-writing muxer would write (WAV: keys `ff_riff_write_info` writes; AIFF: title/author/copyright/comment; AU: title/artist/album/track/genre; others: any key), WAV/W64 fact-chunk codecs when the audio timestamps do not follow the sample count (and for FLAC), AIFF with more than two channels, rawvideo whose timestamps are not the DefaultDuration clock, rawvideo with a Colour element plus conversion or filters, rawvideo with a sample aspect ratio plus filters, resizing or `-aspect`, and H.264 without passthrough timing.
- `null` and `avi` have both a default video and a default audio codec, so an audio-only input selects its audio stream for them (as `map_auto_audio` does); an input with both kinds needs `-vn` or `-an`.
- A command that selects no stream fails with Native's "Output file does not contain any stream" (exit 234); a `-map` that matches nothing with "Stream map '' matches no streams." (exit 234).

## Known limits

- The `max_interleave_delta` flush (10 s) is not modelled; inputs whose streams drift apart by more than that are refused.
- The `find_stream_info` packet buffer is modelled through its probesize (5,000,000 bytes); H.264 streams are assumed to have their first DTS within it.
- The pre-existing PCM-path AIFF muxer writes a channel bitmap where Native writes a layout tag for three or more channels (also for raw PCM input); Matroska input refuses that case instead of inheriting it.

## Evidence

- `tests/unit/matroska-demux.test.ts`: an independent recursive restatement of the frame index (offsets, sizes, timestamps, durations, keyframes) on 18 hand-built layouts and the 14 committed files; the probe score, codec mapping, tag conversion order, SeekHead targets, bounded reads, budgets and cancellation; `av_add_stable`, FLAC block sizes, the H.264 parser and reorder DTS, interleaving and the keyframe drop; the committed files' recorded Native digests (28 copy listings, 9 WAV and 6 rawvideo decodes) and refusals that open no output.
- `tests/differential/matroska-demux.test.ts` runs the pinned reference at test time: 169 copy listings (reference-muxed PCM/FLAC/rawvideo/H.264 inputs, all 26 frozen H.264 MP4 inputs remuxed, the hand-built layouts and the committed files, plus map/selection/frame-limit variants), 248 decodes (PCM and FLAC to WAV/raw/AU with conversions, rawvideo to rawvideo/framecrc/yuv4mpegpipe, H.264 to rawvideo/framecrc), 103 ffprobe outputs, refusals where Native succeeds (including decoded PCM to Matroska, FLAC and AVI, by `-f` and by extension), Native's exit status for audio-only inputs to `-f null`, the Node CLI launchers and the timed backend refusal.
- Fixtures: [`tests/fixtures/matroska`](../../tests/fixtures/matroska/README.md).

## ALAC

`A_ALAC` tracks are decoded by the ALAC route, which prepends the 12-byte atom header to CodecPrivate as
matroskadec.c does. See [ALAC](alac.md).
