# AVI muxer and demuxer (rawvideo and PCM streams)

This is a scoped port of `libavformat/avienc.c` and `avidec.c` (with the `riffenc.c`, `riffdec.c` and `rawutils.c` pieces they use) at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`. An AVI file here carries **one** stream: rawvideo video, or `pcm_s16le`, `pcm_u8` or `adpcm_ima_wav` audio.

Notices: `packages/containers/NOTICE-AVI` and `packages/avformat/NOTICE-AVI`. Capabilities: `muxer.avi` and `demuxer.avi` (both `partial`).

## Code

| File | Role |
|---|---|
| `packages/containers/src/avi/avi-header.ts` | `avi_write_header` as one byte layout: RIFF/`AVI `, `hdrl`, `avih`, `strl`/`strh`/`strf` (BITMAPINFOHEADER or the WAVEFORMAT from the WAV port), the JUNK-tagged OpenDML super index reservation (`write_odml_master`, 256 entries), `vprp`, the JUNK `odml`/`dmlh` reservation, `LIST INFO`/`ISFT`, the 1016-byte JUNK padding and `LIST movi`. Also the codec tag table, `ff_parse_specific_params`, the master index estimate, idx1 entries and `ff_reshuffle_raw_rgb`. |
| `packages/containers/src/avi/avi-mux.ts` | `AviWriter`: a front-to-back writer over a planned chunk sequence. `aviVideoChunks` is `write_skip_frames` plus `avi_write_packet_internal`. |
| `packages/containers/src/avi/avi-demux.ts` | `openAviFile`: `get_riff`, the flat `avi_read_header` loop, `avi_load_index`/`avi_read_idx1` (data offset rule, AVIIF_INDEX key flags), the movi chunk table (headers only, bounded reads), `avi_read_packet`'s audio packet sizes and `calculate_bitrate`. |
| `packages/containers/src/avi.ts` | The registry descriptor `avi` for the PCM backend: audio mux (`muxAviAudio`) and audio demux (`openAviPcm`). |
| `packages/avformat/src/avi-output.ts` | Video output on the declared rawvideo path: `prepareAviVideoOutput` (selection, the mpeg4 default refusal, option refusals), the lazy destination and the planned or buffered video mux. |
| `packages/avformat/src/avi-input.ts` | Video input: stream copy to framemd5/framecrc/rawvideo/avi, and decoding through the rawvideo backend over a virtual file of tight, top-down frames. |
| `packages/avformat/src/index.ts`, `raw-video.ts` | Routing: AVI video output for declared rawvideo input; undeclared AVI input is detected by its `RIFF....AVI ` head before the PCM path, and an audio-only file is handed to the PCM path as `-f avi`. |
| `packages/containers/src/registry-descriptor.ts`, `registry-table.ts` | Two additive contract fields: `mux.nativeDefaultCodec` (a command without `-c` is refused instead of silently using `defaultCodec`) and the `framing` argument of `mux.validate`, so a muxer whose layout depends on packet boundaries can refuse before the output exists. |

### Why the output is written once, front to back

Native writes the header with placeholder counters, the chunks, idx1, and then seeks back to patch `avih` total frames, `strh` length and suggested buffer size, and the RIFF and `movi` sizes. The output handles here never seek. Every counter is therefore planned before the first byte:

- **Audio** (PCM path): the chunk sizes are the native packet boundaries the PCM path already passes as `framing` (the same regrouping framecrc uses), or one block per packet for `adpcm_ima_wav`.
- **Video, plain rawvideo path**: every frame's timestamp is known before decoding (`range.ptsForFrame`), so `write_skip_frames` is simulated on the timestamps and the frames stream through.
- **Video, synchronized path** (`-r`, `-fpsmax`, `-fps_mode`, or the rawvideo rate probe): the frame count is known only at the end. The packets are held in memory within `maxResidentBytes`; a larger output is refused and nothing is published.

The destination opens only when the first byte is written, so every refusal precedes the output.

## Muxer

### Header fields

- `avih`: microseconds per frame from the stream time base the CLI hands over (`1000000 * num / den`, int64 truncation), `bitrate / 8` with `bitrate = min(bit_rate, INT32_MAX)`, flags `TRUSTCKTYPE | HASINDEX | ISINTERLEAVED`, total frames (video packets including placeholders), one stream, 1 MiB buffer, video width and height.
- `strh`: scale/rate from `ff_parse_specific_params` reduced by their gcd (video: the stream time base, with `avi_write_header`'s 1/600 substitution above 1000 fps, refused here; PCM: `block_align * 8` over the bit rate; `adpcm_ima_wav`: `frame_size` over the sample rate). Length is the packet count, or the audio bytes divided by `block_align`. The suggested buffer size is the largest chunk.
- `strf`: BITMAPINFOHEADER with the codec tag, a negative height for BI_RGB ("we always store RGB TopDown"), `bits_per_coded_sample` (24 when 0) and `(width * height * bits + 7) / 8` in C int arithmetic; or `ff_put_wav_header`'s bytes (WAVEFORMATEX with `wSamplesPerBlock` for `adpcm_ima_wav`, WAVEFORMATEXTENSIBLE above 48 kHz or for non-mono/stereo layouts).
- `vprp` when the stream SAR is positive (`-aspect`): `(2 * rate + scale - 1) / (2 * scale)`, the display aspect `av_reduce(sar * width / height, 0xFFFF)`, one progressive field.
- The master index reservation is 256 entries unless `avi_write_header`'s estimate (`ceil(duration * bitrate / 8 * 1.10 / 1 GiB) + 1`) is larger; that case is refused.
- `LIST INFO` with `ISFT Lavf63.1.102`, except with `-fflags +bitexact` or `-bitexact` (mux.c removes the encoder tag).

### Video (declared rawvideo input, `-c:v rawvideo` or `-c:v copy`)

- Pixel formats whose AVI stream native demuxes back to the same format: `yuv420p` (`I420`), `yuv422p` (`Y42B`), `gray` (`Y800`), `nv12`, `nv21`, `rgba` (`RGBA`), and BI_RGB `bgr24`, `bgra` and `rgb555le` (written with 16 bits per pixel; the bit rate keeps 15). These are the `raw_pix_fmt_tags` fourccs that `validate_codec_tag` keeps; the unit test derives them from the pinned sources. Every other pixel format is refused: native writes it with an "output file will be unreadable" error, or needs palette chunks.
- BI_RGB rows are padded to 4 bytes (`ff_reshuffle_raw_rgb`).
- The encoder bit rate is `ff_guess_coded_bitrate`: bits per pixel times width times height times the encoder frame rate (the buffersink rate, `-r` or `-fpsmax`), which can differ from the time base (an empty input with `-r`).
- AVI selects `VSYNC_VFR` when neither `-r` nor `-fpsmax` is given (`ffmpeg_mux_init.c`); timestamp gaps become empty `00dc` chunks with index flags 0 after the first packet, and the last packet's duration is filled at the trailer.
- Stream copy keeps the rawvideo demuxer's codec tag, `bits_per_coded_sample` 0 (written as 24) and its bit rate (`frame bytes * 8 / time base`). BI_RGB copy fails in native (`ff_reshuffle_raw_rgb` gets a zero stride, exit 234); it is refused with exit 234 before any output.

### Audio (PCM path: WAV, raw PCM and every registered PCM input)

- `-c:a pcm_s16le`, `pcm_u8`, `adpcm_ima_wav` (with `-block_size`) and `-c copy` of those codecs.
- Chunks follow the native packets, so time selection (`-ss`, `-t`, `-to`), `-frames:a`, reframing (`asetnsamples`), padding (`apad`), `atrim`, resampling, remixing and other filters keep native's chunk sizes.
- A command without `-c:a` is refused: native's default is `ac3` (or mp3 with libmp3lame).

## Demuxer

- Undeclared inputs are recognized by `RIFF....AVI `; `-f avi` declares one. RIFF WAVE detection keeps its four-byte probe.
- **Audio** (`pcm_u8`, `pcm_s16le`, plain or extensible PCM): packets are `avi_read_packet`'s sizes (whole chunks for one-byte samples, at most 1024 samples otherwise), with `dts = bytes / block_align` in the stream time base. The file must give equal packets but the last, and a `1/sample_rate` time base. Every PCM-path output works: WAV, raw PCM, framemd5, framecrc, framehash, AVI and the others, with or without copy.
- **Video** (the scoped rawvideo formats):
  - `-c copy` to `framemd5`, `framecrc`, `rawvideo` and `avi`, with `-frames:v`. Packets have `dts = pts =` frame number, duration 1, and every packet a keyframe: avidec reads idx1's AVIIF_KEYFRAME, but `compute_pkt_fields` in `demux.c` sets `AV_PKT_FLAG_KEY` for intra-only codecs (`ff_is_intra_only`), so rawvideo packets are always keyframes even when idx1 clears the flag. A positive-height BI_RGB stream carries avidec's 9-byte `BottomUp` extradata, printed as `#extradata` and keeping the copied AVI bottom-up.
  - Decoding to `rawvideo`, `framecrc`, `yuv4mpegpipe` and `avi` through the rawvideo backend. Filters, `-pix_fmt`, `-s`, `-r`, `-frames:v`, `-t`, `-ss` and the rest of that backend's options apply. The decoder input is a virtual file of tight top-down frames: rawdec's row stride (aligned to 4 for `bgr24` and `rgb555le` when the packet holds it) and its BottomUp flip.
- Tags other than `ISFT` (`LIST INFO` entries, `strn`, `IDIT`) are input metadata. Native carries it into WAV/AIFF/AU/AVI outputs, so those outputs are refused; framemd5, raw and the other tagless muxers accept such files. For video inputs the only tag-writing output reachable is AVI (copy or decode), which is refused; framemd5, framecrc, rawvideo and yuv4mpegpipe proceed.

## Evidence

Pinned darwin-arm64 reference (`.build/reference/ffmpeg`, sha256 `1b86106f…`). Native writes real, seekable files (a pipe gives the non-seekable layout). Every accepted case is compared byte for byte.

| Suite | Cases |
|---|---|
| `tests/differential/avi-audio.test.ts`: WAV and raw PCM input, mono/stereo, 8000 and 44100 Hz, 0/1/1000/9001 samples, `pcm_s16le`/`pcm_u8`/`adpcm_ima_wav`/copy, with and without bitexact | 256 |
| Native PCM AVI demuxed by probe and by `-f avi` to framemd5 (copy and decode), framecrc, WAV (copy and encode), raw PCM, AVI (copy and encode); the port's own AVI demuxed again | 544 |
| Chunking after `-ss`/`-t`/`-to`, `-frames:a`, `asetnsamples`, `apad`, `atrim`, `volume`, resampling (also to 96 kHz, extensible), remixing, `adpcm_ima_wav` block sizes, 4 and 5 channels | 36 |
| `tests/differential/avi-video.test.ts`: 12 rawvideo sources (9 pixel formats, odd sizes) × 21 variants (codecs, `-pix_fmt`, filters, `-s`, `-r`, `-fpsmax`, `-frames:v`, `-t`, `-ss`, `-aspect`, `-fps_mode vfr`) | 246 accepted, 5 native exit-234 BI_RGB copies |
| Stream clocks: 0/1/3/7 frames with and without a partial tail × input rates (`-t 0`, `30000/1001`, `1/3`, `12.5`, input `-r`) × output variants | 212 accepted, 28 scoped copy refusals |
| 11 native AVIs (`-framerate`, `-flipped_raw_rgb 1` bottom-up BI_RGB, `-aspect` vprp) × 18 copy/decode variants × probe/`-f avi`, plus the port's own files | 357 accepted, 44 scoped refusals (decoding a vprp aspect) |
| `tests/integration/avi-cli.test.ts`: the real Node launcher (`tools/cli/run.mjs`) against native | 9 byte-exact runs, 1 refusal run |

`tests/unit/avi.test.ts` (10 tests):

- It compares the muxer with a naive field-by-field restatement of `avienc.c`: 324 video files over 9 formats, sizes, clocks, SARs and frame counts, 216 PCM files over framing groups, and `adpcm_ima_wav`.
- It derives the codec tags and BI_RGB depths from `raw_pix_fmt_tags.h`, `riff.c` and `raw.c`.
- It checks skip-frame placeholders and the 60000 limit, the master index, the 1 GiB limit and abort.
- It checks the demuxer: idx1 relative and absolute offsets, raw idx1 key flags versus all-keyframe rawvideo packets, metadata, OpenDML detection, bounded reads and packet sizing.
- It checks the refusals through the backend, with no output opened.

## Known gaps (excluded from the suites, not caused by AVI)

- Upscaling `rgb555le` 2x2 to 3x5 differs from native on every rawvideo output.

## Unsupported (refused before any output)

- Multiple streams in either direction: video and audio together, or more than one audio stream.
- OpenDML: outputs beyond 1 GiB (AVIX segments), and inputs with `indx`/`ix##`/`dmlh`.
- Compressed video codecs, including native's default `mpeg4`.
- Audio codecs other than the three above, including native's default `ac3`.
- Pixel formats outside the scoped set, and palettes.
- Muxer options: `-reserve_index_space`, `-write_channel_mask` and `-flipped_raw_rgb` (unknown to the CLI parser), plus `-metadata`, `-metadata_header_padding`, `-flags`, `-enc_time_base`, `-fps_mode cfr`/`passthrough`, `-filter_complex` and multiple inputs or outputs.
- AVI input: decoding a vprp aspect, empty (skipped) frames, frames of varying size, non-zero `dwStart`, extradata, `adpcm_ima_wav` audio, and stream copy with time options or with a partial last rawvideo frame.
- Timestamp-changing audio filters (`asetpts`) before an AVI output.
- Workers/R2 tests are not part of this change.
