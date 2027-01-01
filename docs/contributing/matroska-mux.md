# Matroska muxer (`-f matroska`, `.mkv`)

A scoped port of pinned FFmpeg 9.0.2 `libavformat/matroskaenc.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). It writes byte-identical files to the pinned reference for `-bitexact` runs of four routes. Provenance is in `packages/containers/NOTICE-MATROSKA`. The muxer is `packages/containers/src/matroska/mux.ts`. The routes are in `packages/containers/src/matroska/pcm.ts`, `packages/containers/src/formats/matroska.ts`, `packages/avformat/src/matroska-output.ts`, `matroska-mp4.ts` and `matroska-flac.ts`.

## Routes

| Input | Command shape | Track |
|---|---|---|
| WAV, AIFF, AU, raw PCM (PCM backend registry) | `-c:a pcm_s16le\|pcm_s24le\|pcm_s32le\|pcm_f32le\|copy` | `A_PCM/INT/LIT` or `A_PCM/FLOAT/IEEE`, `BitDepth` from `av_get_bits_per_sample`, stream tag `ENCODER=Lavc <codec>` unless copied |
| `-f rawvideo` | `-c:v rawvideo` | `V_UNCOMPRESSED`, `ColourSpace` fourcc, `DefaultDuration` from the frame rate, `ENCODER=Lavc rawvideo` |
| MP4/MOV (ISO BMFF, declared `-f mp4\|mov\|m4a` or an undeclared input whose first box is `ftyp`) | `-c copy` of `avc1` video | `V_MPEG4/ISO/AVC`, `CodecPrivate` = the avcC record, stream `HANDLER_NAME`/`ENCODER` tags, global `MAJOR_BRAND`/`MINOR_VERSION`/`COMPATIBLE_BRANDS` |
| FLAC (`fLaC` magic or `-f flac`) | `-c copy` | `A_FLAC`, `CodecPrivate` = `fLaC` + last-block STREAMINFO header + the 34-byte STREAMINFO |

The output format is `-f matroska`, or a `.mkv` path without `-f`, as `av_guess_format` picks. `.mka` selects the separate `matroska` audio muxer and is not claimed. `-f webm` and `.webm` select the webm muxer, the same port in WebM mode. See [WebM muxer](webm-mux.md).

Ogg Opus and Vorbis stream copy (`-c copy`) also goes to the matroska muxer as `A_OPUS`/`A_VORBIS`, with the track parameters of the WebM route (CodecDelay, SeekPreRoll, TOC BlockDurations and DiscardPadding for Opus, Xiph-laced CodecPrivate for Vorbis).

## What is ported

- The EBML header (DocType `matroska`, DocTypeVersion 4, DocTypeReadVersion 2), and a Segment with an 8-byte size patched at the trailer.
- A SeekHead reserved as a 161-byte Void and rewritten at the trailer: Info, Tracks, Tags, then Cues.
- `Info` with `TimecodeScale` 1000000 and `MuxingApp`/`WritingApp` `Lavf` under bitexact. It has `Title` from a `title` tag and no `SegmentUID`. `Duration` is reserved as an 11-byte Void, then written as the double of the largest `pts + duration`.
- `Tracks`: TrackNumber, UID `i + 1` (bitexact), FlagLacing 0, Name, Language (`und` default), FlagDefault 0 for non-default dispositions, CodecID, TrackType and DefaultDuration. Then Video or Audio, `MaxBlockAdditionID` 0 (plus the 11-byte Void for video), and CodecPrivate through `mkv_put_codecprivate`.
- The video element: PixelWidth/Height, `FlagInterlaced` 2 for progressive, display size, `ColourSpace` and `Colour`.
  - Display size: DisplayUnit 4 without a sample aspect ratio. With one, DAR `DisplayWidth`/`DisplayHeight`/`DisplayUnit` 3 when `av_rescale(width, sar)` differs from the width, and nothing otherwise.
  - `Colour` holds transfer, matrix, primaries, range and chroma siting. Siting is written for LEFT to TOP only, through `av_chroma_location_enum_to_pos`.
- `Tags`: a global Tag when any global tag survives `mkv_check_tag_name`, then one Tag per track whose DURATION SimpleTag is reserved. DURATION is rewritten at the trailer as `%02d:%02d:%012.9f` over 19 bytes.
  - Keys go through `ff_mkv_metadata_conv` (`performer`→`LEAD_PERFORMER`, `track`→`PART_NUMBER`), then upper case with spaces as underscores.
  - `title`, `stereo_mode`, `creation_time`, `encoding_tool`, `duration` and the track `language` are filtered out.
- Clusters with their CRC32 and Timecode.
  - A new cluster starts at more than 5 MiB, more than 5000 ms, a video keyframe after 4 KiB, or an int16 relative-timestamp overflow.
  - Audio packets are cached one packet, as `mkv_write_packet` does, so a cluster decision for packet *n* precedes writing packet *n-1*.
  - Blocks are SimpleBlocks. A BlockGroup is used with BlockDuration (and ReferenceBlock for non-keyframes) when a duration matches neither the low nor the high default duration.
- Cues: every video keyframe, or the first keyframe per cluster for audio-only files. They are sorted by pts, with CueTrack, CueClusterPosition (segment-relative) and CueRelativePosition.
- Every level-1 element carries a CRC32 (write_crc32 defaults to 1). The tentatively written Info/Tracks/Tags keep a 6-byte Void until the trailer replaces it with the CRC.
- The packet clock (`createMatroskaClock`). Packets are rescaled to 1/1000 with `av_packet_rescale_ts`. Audio copy uses `av_rescale_delta`, whose simple branch applies for any time base not coarser than 1/1000.
  - The invalid-DTS median guess and the `AVFMT_TS_NONSTRICT` monotonic correction of `mux_fixup_ts` come next. Then `avoid_negative_ts` make_non_negative on the first written packet's pts.
  - Multiple H.264 tracks are interleaved on the 1/1000 DTS with ties by stream index, as `ff_interleave_packet_per_dts` does.

Stream parameters are what the native demuxers and CLI hand the muxer:

- MP4: `avg_frame_rate = av_reduce(timescale * samples, sum(stts), INT_MAX)`. Width/height are the cropped SPS size.
  - VUI range, colour description (reserved or unnamed values become unspecified) and chroma location follow `h2645_vui.c`: LEFT without `chroma_loc_info`, unspecified without VUI.
  - Sample aspect ratio comes from `pasp`, else the SPS VUI. Disposition comes from the `tkhd` enabled flag, with the `set_dispositions` first-default rule.
  - Stream metadata is the `hdlr` name (`handler_name`) and the compressor name (`encoder`). Global metadata is the ftyp brands. The udta `©too` encoder item and `encoder` are removed under bitexact (`libavformat/mux.c`).
  - `-map_metadata`, `-map_chapters` and `-metadata` follow copy_meta/of_add_metadata, and an ffmetadata file may be the second input (see [ffmetadata.md](ffmetadata.md)); TrackLanguage comes from the output stream's `language` tag.
- FLAC: disposition 0, `bits_per_raw_sample` from STREAMINFO, no frame size. So there is no DefaultDuration and no BlockDuration. The copy timing reuses `timeFlacCopyPackets` (input/output `-ss`/`-t`/`-to`).
- rawvideo: the encoder frame rate (declared `-framerate`), progressive. Color metadata is what the reference filter graph gives the encoder: `gray` full range, `rgba` full range with GBR matrix, the rest unspecified.
- PCM: disposition 0, no frame size, and native packet boundaries rebuilt from the backend's chunks through `framing` (`regroupPcmPackets`). This includes resampling schedules and filter sections.

The muxer holds the whole output in memory until the trailer: a quarter of `maxResidentBytes`, with a `resource-budget` error beyond that. It then writes it in `maxWriteBytes` chunks and commits. Nothing is written when any step fails; the output is aborted.

## Refused (before any output is created)

- Runs without an output `-bitexact` or `-fflags +bitexact`. Native SegmentUID and TrackUIDs come from `av_get_random_seed`, so such files cannot be matched. This is a documented known difference, not a silent fallback.
- Every muxer option (`-reserve_index_space`, `-cues_to_front`, `-cluster_size_limit`, `-cluster_time_limit`, `-live`, `-dash`, `-write_crc32`, `-default_mode`, `-allow_raw_vfw`, ...) on Matroska outputs. The cluster, live and dash options are accepted on WebM outputs only; the rest are unsupported CLI options. Default `reserve_index_space`, cluster limits and `live=0` seekable output are what is implemented.
- PCM:
  - no `-c:a`, because the native default encoder is ac3 or vorbis;
  - codecs other than the four scoped ones (the native `A_MS/ACM` and big-endian mappings are not ported);
  - inputs with global metadata (the registry rule, `info.metadata`), which Native copies into Info/Title and a global Tag: WAV LIST/INFO entries other than ISFT and other ancillary chunks (bext, ID3, cue, ...), AIFF NAME/AUTH/(c) /ANNO/ID3 chunks, AU annotations with a terminated title/artist/album/track/genre entry, and NIST SPHERE fields. An ISFT-only INFO list (every non-bitexact Lavf WAV) is accepted: it becomes the global `encoder` tag, which `libavformat/mux.c` deletes under bitexact;
  - `asetpts` retiming chains.
- rawvideo:
  - pixel formats outside `yuv420p yuv422p gray nv12 nv21 rgba`;
  - implicit codec;
  - filters, conversion, resizing, `-aspect`, output rate options and probed decoder rates.
  - Native fails on RGB formats with "Raw RGB is not supported Natively in Matroska". Its other scoped formats need layouts the rawvideo path lacks.
- MP4:
  - any selected stream that is not `avc1` video, for example AAC;
  - no ftyp, or a `qt  ` major brand (QuickTime Pascal strings and `vendor_id`);
  - when the copied metadata holds it: a creation time (DateUTC), udta other than the iTunes text items of [ffmetadata.md](ffmetadata.md), moov `meta`, track udta/meta, non-UTF-8 strings, keys the muxer refuses;
  - copied chapters (from an ffmetadata second input), which the muxer port does not write;
  - sample entry boxes other than `avcC`/`btrt`/`pasp`, non-avcC extradata, field-coded SPS;
  - flagged (discarded) samples and missing timestamps.
- FLAC:
  - non-copy codecs (the FLAC encoder feeds only the flac muxer, and decoding to PCM for Matroska is not routed);
  - pictures, chapters, a `WAVEFORMATEXTENSIBLE_CHANNEL_MASK` layout, Vorbis comments other than `ENCODER`;
  - more than two channels, sample rates below 1000 Hz, `-frames`.
- Subtitles, attachments and chapters cannot be expressed by any route.

## Known differences and limits

- Multiple-track interleaving assumes per-stream monotonic DTS and no `max_interleave_delta` early flush. A first written packet with negative pts in a multi-track file is refused, because native peeks the interleaving queue there.
- The MP4 stream tag order is handler then compressor, which holds when `hdlr` precedes `minf` (every file FFmpeg writes).
- H.264 field order is taken as progressive for frame-only SPS. The `h264_parser` TT/BB outcome for frame pictures with unequal field POCs is not modelled; the frozen corpus has none.

## Evidence

- `tests/unit/matroska-mux.test.ts` covers:
  - an independent naive restatement of the file layout (header, SeekHead, Info, Tracks, Tags, clusters with the audio delay, BlockGroups, int16 splits, Cues, bitwise CRC32) compared byte for byte;
  - the packet clock fixups, DURATION formatting, tag conversion and filtering, colour/DAR elements, the registry descriptor and regrouping, the avcC SPS/VUI parameters, and refusals, budgets and cancellation with abort.
- `tests/differential/matroska-mux.test.ts` runs the pinned reference at test time and compares whole files byte for byte, plus the framemd5 Native reads back from both:
  - PCM encode/copy over four codecs, rates and layouts, with time selection, frame limits, filters, resampling, remixing and raw PCM input;
  - nine rawvideo cases;
  - all 24 frozen H.264 MP4 inputs, plus map and declared-format cases and the two cropped HD inputs;
  - FLAC copy of five encoded sources with time selection;
  - the Node CLI launcher on every route;
  - 14 refusals that create no output;
  - tagged WAV, AIFF and AU inputs (Native output shown to contain the tag) refused on the API and the CLI launcher, the same inputs refused for the WAV, AIFF and AU muxers, and four metadata-free header variants (ISFT-only INFO, an INFO zero-code entry, an AU comment and an unterminated AU annotation) byte-identical.
- `tests/unit/pcm-input-metadata.test.ts` restates which WAV chunks, AIFF chunks and AU annotations the pinned demuxers export as global metadata.

## ALAC

Encoded ALAC (`-c:a alac` from WAV, bitexact only) is written as `A_ALAC` with the magic cookie minus its 12-byte
atom header as CodecPrivate, BitDepth 16/24 and DefaultDuration 4096/rate. See [ALAC](alac.md).
