# MJPEG encoder, .jpg output and the raw mjpeg muxer

This ports the fixed-quantizer baseline subset of the pinned FFmpeg 9.0.2 MJPEG encoder, from commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`:

- `libavcodec/mjpegenc.c`: `record_block`/`encode_block`, `mjpeg_encode_mb`/`mjpeg_record_mb`, `mjpeg_build_optimal_huffman`, `mjpeg_encode_picture_frame`, `ff_mjpeg_encode_stuffing`, `mjpeg_encode_init`, the `huffman` and `force_duplicated_matrix` AVOptions and `mjpeg_get_supported_config`
- `libavcodec/mjpegenc_common.c`: `ff_mjpeg_encode_picture_header`, `jpeg_put_comments`, `jpeg_table_header`, `ff_mjpeg_init_hvsample`, `ff_mjpeg_escape_FF`, `ff_mjpeg_build_huffman_codes`, `ff_mjpeg_encode_dc`
- `libavcodec/mjpegenc_huffman.c` with `AV_QSORT` from `libavutil/qsort.h`
- the intra path of `libavcodec/mpegvideo_enc.c`: `update_qscale`, the MJPEG matrix scaling in `encode_picture`, `ff_convert_matrix`, `encode_mb_internal` with `emulated_edge_mc`, `dct_quantize_c`, `clip_coeffs`
- the forward DCTs `ff_jpeg_fdct_islow_8` (`jfdctint_template.c`) and `ff_fdct_neon` (`aarch64/fdctdsp_neon.S`), selected as `fdctdsp.c` and `aarch64/fdctdsp_init_aarch64.c` do
- `put_bits.h`, the raw `mjpeg` muxer of `libavformat/rawenc.c`, and the limited-to-full range conversion of the legacy scaler (`libswscale/swscale.c`, `output.c`, `aarch64/range_convert_neon.S`)

Notices: `packages/avcodec/NOTICE-MJPEG`, `packages/avformat/NOTICE-MJPEG` and `packages/swscale/NOTICE`.

Capabilities, all `partial`: `encoder.mjpeg`, `muxer.mjpeg`, `pixelFormat.yuvj420p`, `pixelFormat.yuvj422p`, `pixelFormat.yuvj444p`. The `muxer.image2` and `muxer.image2pipe` notes list the new encoder.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mjpeg-encode.ts` | `encodeMjpeg` encodes one picture to a complete JPEG packet; `mjpegQscale` and `mjpegQuantMatrix` are the quantizer mapping. |
| `packages/avcodec/src/mjpeg-fdct.ts` | `jpegFdctIslow8` and `fdctNeon`. |
| `packages/avcodec/src/mjpeg-huffman-encode.ts` | `optimalHuffmanTable` (package merge and `AV_QSORT`) and `buildHuffmanCodes`. |
| `packages/swscale/src/range-convert.ts` | `convertYuvRangeToJpeg` for 8-bit planar YUV at the same size. |
| `packages/avformat/src/mjpeg-output.ts` | `parseMjpegEncoderOptions` (option parsing, refusals, fdct choice) and `negotiateMjpegPixelFormat`. |
| `packages/avformat/src/raw-video.ts` | Declared rawvideo input to image2, image2pipe and `-f mjpeg`, with CFR timing. |
| `packages/avformat/src/jpeg-backend.ts` | Decoded JPEG input to the same outputs, through the linear chain. |
| `packages/avformat/src/image2-output.ts`, `index.ts` | `mjpeg` joins the image2 encoders. A `.jpg`/`.jpeg` output from an undeclared JPEG-named input, or from a codec-less image2pipe input, waits for the input probe before the image2 refusal. |
| `packages/cli/src/index.ts` | Adds `-q`, `-qscale`, `-qmin`, `-qmax`, `-huffman`, `-force_duplicated_matrix` and `-dct`. |

## Encoder

### Quantizer

`-q:v N` (also `-q`, `-qscale`, `-qscale:v`, `:0` and `:v:0`; the last one that applies to the video stream wins) sets `global_quality = (int)(118 * N)`. `update_qscale` turns this into `qscale = (lambda * 139 + 8192) >> 14`, clipped to `[qmin, qmax]` (defaults 2 and 31; `-qmax` goes up to 1024). So `-q:v 1` needs `-qmin 1`, `-q:v 0` gives 2, and `-q:v 200` gives 31.

The DQT matrix is `clip_uint8(ff_mpeg1_default_intra_matrix[i] * qscale >> 3)`, with DC fixed at 8. Luma and chroma share it, so there is a single table; `-force_duplicated_matrix` writes two. Quantization then runs at qscale 8:
- `qmat = (2 << 21) / (16 * matrix)`
- the DC is divided by 64 with C truncation
- AC levels use the intra bias 96 (`3 << (QUANT_BIAS_SHIFT - 3)`), the `dct_quantize_c` threshold test and zig-zag `last_non_zero`
- `clip_coeffs` clips to ±1023 when the OR of the levels exceeds 1023

### Forward DCT

`-dct auto` (the default) and `-dct neon` take `ff_fdct_neon` on the darwin-arm64 profile. Its lanes are reproduced exactly: wrapping 16-bit adds, 32-bit `smull`/`smlal`, `rshrn` by 12 and 14, `shl`/`srshr` for the DC/4 terms. `-dct int`, `mmx` and `altivec`, and every choice under `-cpuflags 0`, take `ff_jpeg_fdct_islow_8`: PASS1_BITS 4, wrapping 32-bit `MULTIPLY`, int16 stores. The two give different coefficients. `fastint` (`ff_fdct_ifast`) and `faan` are refused. The linux-x64 profile is refused too, because its inline SSE2 `ff_fdct_sse2` and `dct_quantize_sse2`/`ssse3` are not ported.

### Blocks and entropy coding

Macroblocks are 16x16. A macroblock that crosses the picture edge reads `emulated_edge_mc`'s clamped copy, so edge samples are replicated. For chroma, the clamp uses the rounded-up chroma size.

Block order:
- 4:2:0: Y0..Y3, Cb, Cr
- 4:2:2: Y0..Y3, Cb top, Cb bottom, Cr top, Cr bottom
- 4:4:4: two 8x16 MCUs per macroblock. The right MCU is skipped when `16 * mb_x + 8` reaches the width.

The DC predictors start at 128.

By default, `-huffman optimal` records every symbol of the picture (`mjpeg_encode_coef`: run/size code and mantissa). It then builds the four tables with the package-merge algorithm, which adds a zero-count symbol 256 to keep the all-ones code free, and writes the header after the scan. `AV_QSORT` is not stable. Its exact swap sequence decides which of several equally frequent symbols gets the longer code, so it is ported line by line. `-huffman default` uses the Annex K tables.

### Headers

In order:
1. SOI
2. JFIF APP0, only when the encoder sample aspect ratio has two positive terms. Ratios above 65535 are reduced with `av_reduce`, and the units byte is 0.
3. COM `Lavc63.1.102`, left out with `-bitexact` (not with `-fflags +bitexact`)
4. COM `CS=ITU601`, for yuv4xxp with a non-JPEG range, or an MPEG range. Full-range input never reaches this, so it never appears on these paths.
5. DQT
6. DHT, with all four tables in one segment
7. SOF0 (8-bit, three components, sampling 2x2/1x1/1x1, 2x1 for 4:2:2, 1x2 for 4:4:4)
8. SOS

The entropy-coded data is padded to a byte with one bits, every 0xFF is followed by 0x00, and EOI closes the packet.

## Pixel formats and range

The encoder lists yuvj420p/422p/444p and yuv420p/422p/444p. At the default `-strict`, `mjpeg_get_supported_config` allows only the JPEG color range.

- Declared rawvideo yuv4xxp has an unspecified range. It keeps its format, and the auto-inserted scale converts it to full range: `lumRangeToJpeg`/`chrRangeToJpeg` on 15-bit samples, then `(x + 64) >> 7`. The NEON variants saturate with `sqshrn`, which is identical for 8-bit input.
- yuvj* rawvideo is demuxed as its storage format and passes unchanged.
- `-pix_fmt` may only rename within the same storage (yuv420p to yuvj420p or back). The bitstream is the same either way.

Decoded JPEG pictures (yuvj*) go through the linear chain, with `-vf`, `-s` and the existing scaler paths. This covers thumbnails with `scale`, flips and crops, and the JFIF aspect ratio follows the chain. CS=ITU601 pictures (yuv4xxp, MPEG range) are range-converted without filters.

## Outputs

- image2: `.jpg`, `.jpeg`, `-f image2` without a name tag, patterns, `-update`, `-start_number`, `-frame_pts`. One file per packet, with the image2 session's overwrite and publication rules.
- image2pipe: packets back to back. Without `-c:v`, image2pipe now defaults to mjpeg, as Native does, instead of silently writing rawvideo.
- The raw `mjpeg` muxer: `-f mjpeg`, or a `.mjpg`/`.mjpeg` name. It accepts only the mjpeg encoder.

Timing is CFR, like image2pipe (VSCFR for decoded JPEG input), with `-r`, `-frames:v`, `-ss` and `-t` on the rawvideo path. Packets are keyframes with a duration of 1.

## Refusals and known differences

All of these are refused before any output is opened:
- No `-q:v`, or a negative one. This is the default `b=200k` mpegvideo rate control, which is not ported.
- `-dct fastint`/`faan`.
- Slice threading (`-thread_type slice` without `-threads 1`). It writes DRI/RST restart intervals with the default tables, and the count depends on the host CPU.
- The linux-x64 profile.
- `-vf`/`-s` on rawvideo input. The scale filter would combine resizing with the range conversion in one pass.
- Filters or `-pix_fmt` conversions on decoded JPEG that leave the yuvj format, filters on CS=ITU601 pictures, gray/yuvj440p/yuvj411p decoded pictures.
- rgb/gray/high-bit-depth rawvideo input, chroma conversions.
- `-strict`, `-intra_matrix`, `-trellis`, `-mbd` and the other mpegvideo options.
- framecrc (the Quality stats side data is not written).
- AVI, Matroska and MP4 muxing.
- H.264, PNG and the other decoded inputs, which do not reach the encoder.

Invalid `-qmin`/`-qmax` (`0 < min <= max`) fail with Native's exit status 234 and message. Native also leaves an empty `.mjpeg` file behind, which the port does not.

Frame threading, the default, does not change the bitstream. `-threads N` and `-thread_type frame` are accepted.

## Tests

- `tests/unit/mjpeg-encoder.test.ts`:
  - both forward DCTs against the ideal transform (600 blocks) and exactly on flat blocks
  - the qscale mapping and matrices
  - the optimal Huffman lengths against a brute-force search of every admissible length vector (120 count tables), with prefix-freeness and the reserved code
  - the header structure through an independent marker walk, with round trips through the ported decoder for all six formats, three sizes and both table modes
  - the range conversion against an independent restatement
  - option parsing, format negotiation, refusals before any write, and the CLI option table
- `tests/differential/mjpeg-encoder.test.ts`, byte-exact against the pinned Native ffmpeg:
  - 216 commands over six formats, six sizes (MCU padding, 1x1, 8x40), q 2/5/31 and both DCT selections
  - 88 option commands (Huffman modes, DCT names, qmin/qmax edges, fractional q, duplicated matrices, bitexact, aspect ratios, threads, timing)
  - 30 image2/image2pipe/.mjpg commands
  - 72 decoded-JPEG re-encodes (all fixtures, scale thumbnails, JFIF aspect ratios, CS=ITU601, multi-picture pipes)
  - option errors with Native's exit statuses
  - refusals
  - round trips through the ported decoder against Native's decoding
  - the Node CLI launcher
