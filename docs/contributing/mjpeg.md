# Baseline JPEG / MJPEG decoder and jpeg_pipe input

This ports the baseline sequential Huffman subset of the pinned FFmpeg 9.0.2 MJPEG decoder, from commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`:

- `libavcodec/mjpegdec.c` (`ff_mjpeg_decode_frame_from_buf`, `ff_mjpeg_find_marker`, the DQT/DHT/SOF/SOS/DRI/APPn/COM handlers, `ff_mjpeg_unescape_sos`, `mjpeg_decode_scan`, `decode_block`) with `mjpegdec.h` restart handling, `mjpegdec_common.c` and the `vlc.c` code assignment
- the two IDCTs `idct=auto` selects on the pinned references: the C simple IDCT (`simple_idct_template.c`, linux-x64 and `-idct simple` / `-cpuflags 0`) and the AArch64 NEON simple IDCT (`aarch64/simple_idct_neon.S`, darwin-arm64)
- `jpegtabs.h` (Annex K tables) and `ff_zigzag_direct`
- `mjpeg_parser.c` with `parser.c` `ff_combine_frame` over 4096-byte image2pipe packets, and the image2 demuxer's one packet per named file
- `img2dec.c` `jpeg_probe` / `img_read_probe`, `rawdec.c` `mjpeg_probe` and `format.c` `av_probe_input_buffer2`

Notices: `packages/avcodec/NOTICE-MJPEG`, `packages/containers/NOTICE-MJPEG` and `packages/avformat/NOTICE-MJPEG`.

Capabilities, all `partial`: `decoder.mjpeg`, `codec.mjpeg`, `demuxer.jpeg_pipe`. `demuxer.image2` is not claimed: only its single-file MJPEG case (one packet, codec from the `.jpg`/`.jpeg` name) is reproduced, because Native picks it for ordinary `.jpg` files.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mjpeg.ts` | `createMjpegDecoder` keeps the `MJpegDecodeContext` state that persists across packets (quantizer and Huffman tables, restart interval, JFIF aspect ratio, `CS=ITU601`, picture size) and decodes one packet per call. `findMjpegMarker` and `inspectMjpegExif` are exported for the demuxing layer and tests. |
| `packages/avcodec/src/mjpeg-idct.ts` | `simpleIdctPutC` and `simpleIdctPutNeon` with their coefficient permutations. |
| `packages/avcodec/src/mjpeg-tables.ts` | Default Huffman tables and the zigzag order. |
| `packages/containers/src/jpeg-stream.ts` | `openJpegStream`: `mode: 'pipe'` is `jpeg_parse` + `ff_combine_frame`; `mode: 'image2'` yields the whole file as one packet. |
| `packages/avformat/src/jpeg-probe.ts` | `jpegProbeScore`, `mjpegRawProbeScore`, `probeJpegInput` (the probe rounds over image2, mjpeg and jpeg_pipe), `image2PipeJpeg` and the MOV/MP4 MJPEG sample-entry check. |
| `packages/avformat/src/jpeg-backend.ts` | Option scope, refusals and execution: decode, the linear filter chain, the sample aspect ratio, the CFR/VFR sync and the rawvideo, framecrc and framemd5 writers. |
| `packages/avformat/src/index.ts` | Routes `-f jpeg_pipe`, `-f image2pipe -c:v mjpeg`, `-f image2` with a JPEG name (all before any output adapter), probed image2pipe input, and undeclared input whose data starts with `FFD8` (after the PNG, QOI, PBM, PNM and BMP probes, before Matroska/MPEG-TS/AVI/MP3). Refuses the raw `mjpeg` demuxer and MJPEG in MOV/MP4. |
| `packages/cli/src/index.ts` | Adds the `-idct` input option and the `-autorotate` / `-noautorotate` flags. |

## Decoder

### Markers and segments

`ff_mjpeg_find_marker` scans for `0xFF` followed (after fill bytes) by a code in `SOF0..COM`. Each handler reads through a bytestream cursor whose unchecked reads past the packet see zeros (the padding), and the scan resumes after what the handler consumed: markers whose handler reads nothing (RSTn, TEM-like codes, DAC) resume right after the marker. APPn errors are only logged; COM, DQT and DRI errors reject the packet; DHT and SOF errors also drop the current picture. SOS errors are ignored, so a broken scan still yields the picture decoded so far at EOI. A packet ending without EOI after a scan emulates EOI. A packet without a picture is `No JPEG data found in image` (a decode error for the CLI).

### Tables

DQT accepts 8- and 16-bit precision. DHT builds a canonical code table exactly as `ff_vlc_init_from_lengths` does (64-bit code accumulator, an over-subscribed tree fails and leaves the slot empty); AC symbols are `value + 16`, with EOB mapped to `16 * 256`. Tables persist across packets; the decoder starts with the Annex K tables in slots 0 and 1.

### SOF and pixel formats

The full `pix_fmt_id` switch is ported, including the sampling-factor normalisation and the upscale detection. Supported results: `gray`, `yuvj420p`, `yuvj422p`, `yuvj444p`, `yuvj440p`, `yuvj411p`, and their `yuv*` forms with `color_range` MPEG when a `CS=ITU601` comment was seen. `color_range` is JPEG for `yuvj*` and unspecified for gray. Any layout that would need the upscale post-pass, RGB component ids, Adobe transform 0, four components, or precision other than 8 bits is refused.

### Scans

Restart handling follows `ff_mjpeg_should_restart`: the first MCU and every `restart_interval` MCUs unescape the next segment (`0xFF00` becomes `0xFF`, fill bytes are skipped, RSTn ends the segment, any other marker ends it before the `0xFF`) into a fresh bit reader, and reset the DC predictors to `4 << bits`. Bits past the segment read as zero and the overread check runs at the start of each MCU, so the last MCU of a truncated scan still decodes from zeros. Blocks are dequantized into `int16` storage (the DC with `av_clip_int16` of a wrapping 32-bit predictor, AC products truncated) at the permuted scantable position, and written only when their top-left corner lies inside the component plane.

### IDCTs

The C routine runs `idctRowCondDC` (with the DC-only shortcut) and `idctSparseColPut`. The NEON routine has no shortcut, narrows the row results to 16 bits (`shrn #11`), adds the column rounding constant 32 in 16 bits, keeps the high halves of the column sums (`addhn`/`subhn`) and saturates after a truncating shift (`sqshrun #4`). They give different pixels; `-idct auto`, `simpleauto` and `simpleneon` take NEON on the darwin-arm64 profile unless `-cpuflags 0`, every other simple IDCT name takes C, and `int`, `faani`, `xvid` are refused.

### Metadata

The JFIF density becomes the sample aspect ratio unreduced (72/72 stays 72/72), zero terms give 0/1, and the value persists in the codec context. EXIF (first APP1 only) is inspected for the IFD0 Orientation; the demuxing layer refuses pictures with an orientation other than 1 unless `-noautorotate` is given, and refuses EXIF it cannot bound. ICC and `_JPS` markers are noted for later encoders.

### Buffers

The first picture buffer of a decoder is zeroed, as the pool's first `av_buffer_allocz` is. Later pictures reuse a buffer whose contents depend on thread timing in Native, so a later picture that was not completely decoded is refused.

## Demuxing and probing

- `-f jpeg_pipe`, `-f image2pipe -c:v mjpeg` and probed image2pipe (the first 2048 bytes satisfy `jpeg_probe`, or no image pipe probe accepts them and `ff_guess_image2_codec` names mjpeg for a `.jpg`/`.jpeg` file) frame the input with the MJPEG parser: everything up to the second SOI, including leading junk, is the first packet; trailing data after the last EOI belongs to the last packet. A SOI split across two 4096-byte reads is refused.
- Undeclared input starting with `FFD8` runs the probe rounds (2048 bytes doubling to 1 MiB, threshold 25 before the last round and at EOF, ties drop the candidate) over image2 (50 for an image2 extension), the raw mjpeg demuxer and jpeg_pipe (51 once EOI is in the window). A `.jpg` whose EOI lies beyond the first 2048 bytes therefore uses image2 (one packet, junk after EOI ignored), a small one jpeg_pipe. The probed image2 demuxer has an opened pb, so `img_read_header` takes the codec from `jpeg_probe` on the first 2048 bytes before the file name: a large JPEG named `.png`, `.bmp`, `.tif`, `.webp` or `.pgm` decodes as mjpeg through image2 too. When that probe rejects the data (or, for image2pipe, no image pipe probe accepts it), Native falls back to the name's codec; Edge decodes the mjpeg names, reports `no decoder found for: none` (exit 234) for names without an image2 codec, and refuses other codecs' names. Several concatenated pictures make jpeg_probe return 0 (second SOI) and the raw mjpeg demuxer win; that is refused. Other demuxers are not scored, so only `FFD8`-led data is claimed.
- Timestamps are the packet index in `1/framerate` (default 25).

## Outputs

`-f rawvideo`, `framecrc` and `framemd5` (with or without `-bitexact`), the rawvideo encoder, `-frames:v`, `-map 0:v`. framecrc/framemd5 use VFR sync (decode errors leave gaps), rawvideo VSCFR. The `#sar` line carries the encoder ratio: the decoded ratio through the linear chain, reduced by every scaler that actually converts (a resize stage, or a `yuvj` to `yuv` change of the same storage, or any `-pix_fmt` change), swapped by transpose, left unreduced by a `scale` to the same size and format, and zeroed by `av_image_check_sar`.

Filters (`-vf`), `-s` and `-pix_fmt` run through the linear filter chain with the decoded `yuvj*`/gray format (its legacy full-range handling). `yuvj440p`/`yuvj411p` pictures are not filtered or converted; chains the library cannot compile or plan, `setsar`/`setdar` and `-pix_fmt +...` are refused.

Errors follow `ffmpeg_dec.c`: each rejected packet is a decode error, `-xerror` stops with 183, and an error rate above `-max_error_rate` (float32, default 2/3) exits 69 after publishing the output. An input without any decodable picture exits 69 or 183 without output; an empty `jpeg_pipe` input is `Output file does not contain any stream` (234).

## Refusals and known differences

- Progressive (SOF2), lossless (SOF3), hierarchical (SOF5-7, 13-15), arithmetic (SOF9-11), JPEG-LS (SOF55/LSE), 12-bit and other precisions, RGB/CMYK/YCCK/Adobe-transformed and upsampled layouts, Metasoft (flipped) and MULTISCOPE streams. Native decodes most of these.
- EXIF orientations other than 1 without `-noautorotate` (Native autorotates).
- Encoders other than rawvideo and [mjpeg](mjpeg-encoder.md) (into `.jpg` image2, image2pipe and `-f mjpeg`), and outputs other than rawvideo/framecrc/framemd5: `out.png` (the png encoder refusal of the image2 adapter), yuv4mpegpipe, gif, AVI.
- Mid-stream size or format changes (Native reconfigures its filter graph), incompletely decoded pictures after the first.
- The raw `mjpeg`, `mpjpeg` and `smjpeg` demuxers, image2 sequences and globs, MJPEG in AVI (existing AVI refusal) and in MOV/MP4 when the input is probed (a declared `-f mov` input still reaches the H.264 route's message).
- The interlaced field-pair mode (`first_picture` shorter than 3/4 of the opened coded height) is not modelled: the decoder opens with coded height 0, so the test never fires. In Native it needs a first SOF shorter than the picture find_stream_info decoded.

## Tests

- `tests/unit/mjpeg.test.ts`: both IDCTs against an independent cosine-sum restatement (800 blocks), the decoder against an independent Annex F baseline decoder on crafted gray, 4:2:0, 4:2:2, 4:4:4, 4:4:0, 4:1:1, restart, non-interleaved, default-table and wrapping-quantizer streams, pixel formats, JFIF, table persistence, truncated scans, refusals, probe scores and routing, the parser split and refusals through the API.
- `tests/differential/mjpeg.test.ts`: 265 commands byte-exact against the pinned Native ffmpeg: the 11 reference-encoded fixtures of `tests/fixtures/mjpeg` (regenerate with `node tests/fixtures/mjpeg/generate.mjs`) on four outputs and three IDCT selections, 13 crafted streams through jpeg_pipe with both IDCTs, 93 filter/conversion/aspect commands, multi-picture streams with rates, limits and decode errors, probing cases, EXIF with `-noautorotate`, and the Node CLI launcher.
- `tests/helpers/jpeg-writer.ts` is an independent baseline JPEG writer for the crafted streams.
