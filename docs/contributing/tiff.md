# TIFF decoder, TIFF encoder and the tiff_pipe demuxer

This ports the baseline paths of the pinned FFmpeg 9.0.2 `tiff` decoder and encoder (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and the `tiff_pipe` demuxer:

- `libavcodec/tiff.c`: `decode_frame`, `tiff_decode_tag`, `init_image`, `set_sar`, `tiff_unpack_strip` (raw, PackBits and LZW), `horizontal_fill`, `deinvert_buffer`, `unpack_gray`, the horizontal predictor and the WhiteIsZero inversion
- `libavcodec/tiff_common.c` (`ff_tdecode_header`, `ff_tread_tag`, `ff_tget*`) with the `bytestream2` reader semantics
- `libavcodec/tiffenc.c` (`encode_frame`, `add_entry`, `encode_strip`, `pack_yuv`, the `dpi` and `compression_algo` options) and `libavcodec/rle.c` (the PackBits encoder)
- `libavcodec/lzw.c` and `libavcodec/lzwenc.c` in `FF_LZW_TIFF` mode (the GIF-mode ports in `lzw-decode.ts`/`lzw-encode.ts` read and write least-significant bit first and change the code width late, so they are not reused)
- `libavformat/img2dec.c` (`tiff_probe`, the `tiff_pipe` demuxer, the image2 demuxer's `tif`/`tiff`/`dng` tags)

Notices: `packages/avcodec/NOTICE-TIFF`, `packages/containers/NOTICE-TIFF-PIPE`, `packages/avformat/NOTICE-TIFF-PIPE`, `packages/avformat/NOTICE-TIFF-ENCODER`.

Capabilities, all `partial`: `decoder.tiff`, `encoder.tiff`, `codec.tiff`, `demuxer.tiff_pipe`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/tiff/decoder.ts` | `createTiffDecoder`: one stateful `TiffContext` (`decode(packet)`, the `TiffCodecContext` the CLI falls back to), `tiffPlaneRows`, `tiffProbeScore`; `TiffDecodeError` (status `INVALIDDATA`, `EINVAL`, `ENOSYS`, `PATCHWELCOME`), `TiffUnsupportedError`, `TiffBudgetError`. |
| `packages/avcodec/src/tiff/encoder.ts` | `encodeTiff(frame, options)`, `packBitsEncode`, `tiffEncoderPixelFormats`, `tiffEncoderSoftware`. |
| `packages/avcodec/src/tiff/lzw.ts` | `TiffLzwDecoder`, `TiffLzwEncoder`. |
| `packages/containers/src/tiff-pipe.ts` | `tiffPipePackets`: the whole input as one packet (libavcodec has no TIFF parser, so `ff_img_read_packet` reads `avio_size` bytes), pts 0, duration 1 in 1/framerate; none for an empty input. |
| `packages/avformat/src/tiff-input.ts` | `routeTiffInput`: `-f tiff_pipe`, undeclared `.tif`/`.tiff` names whose head `tiff_probe` claims, and other names from the dispatcher's generic magic probe. |
| `packages/avformat/src/image2-input.ts` | The `tiff` image decoder of the image2 input pipeline (the tiff_pipe mode, the prescan that refuses before any output, the state and buffer-reuse checks, the fallback parameters of failed pictures). |
| `packages/avformat/src/tiff-output.ts`, `raw-video.ts` | The encoder options, the negotiated encoder format, the packet budget; the encoder on the declared rawvideo path (image2 files and sequences, image2pipe, framecrc/framemd5). |

## Decoder

- Header and IFD: `II`/`MM`, 42, the IFD offset (`off + 14` must fit in the packet); entries must have increasing tags (StripByteCounts excepted), entries of an invalid type are skipped, values that do not fit in four bytes (or IFD tags) are read at their offset with the clamped `bytestream2` seek (offsets past `INT_MAX` clip to 0).
- Tags: width, height, BitsPerSample (one value or the sum of up to five), SamplesPerPixel, Compression (raw, PackBits, LZW; deflate and LZMA fail with ENOSYS because the reference build has neither zlib nor liblzma; unknown values are INVALIDDATA), PhotometricInterpretation (WhiteIsZero, BlackIsZero, RGB, Palette; transparency masks and the Lab/LogL/LogLuv values are PATCHWELCOME), FillOrder, StripOffsets/StripByteCounts (BYTE, SHORT or LONG tables, a missing single strip size becomes the rest of the packet), RowsPerStrip, X/YResolution (the sample aspect ratio through `av_reduce`), PlanarConfiguration, Predictor, ColorMap (BYTE/SHORT/LONG entries shifted to 8 bits), YCbCrSubSampling (only its checks and the `rps % subsampling` test), tile tags, SubIFDs, the ICC profile length check and the GrayResponseCurve count check. Metadata tags (description, software, artist, page number...) only feed frame metadata, which rawvideo/framecrc/framemd5 do not show.
- A thumbnail IFD0 (`NewSubfileType` non-zero) with a SubIFD decodes the SubIFD, as `decode_frame` does without the `subimage`/`thumbnail`/`page` options.
- Pixel formats: monob (1-bit without palette), pal8 (1/2/4-bit indices expanded by `horizontal_fill`, 8-bit with a palette; 2/4-bit without one get the generated grey palette), gray, gray12le, gray16le/be, ya8, ya16le/be, rgb24, rgba, rgb48le/be, rgba64le/be, and planar gbrp, gbrap, gbrp16le/be, gbrap16le/be (planes decoded in TIFF order, then the `FFSWAP`s of `decode_frame`).
- Strips: raw rows (fill order 2 reverses the bits, and then sub-byte palette rows are not expanded), PackBits runs and literals (fill order 2 on the header bytes and the decoded row), LZW per strip with fill order 2 reversing the input. A strip that fails stops the plane without an error: the rows from that strip on keep the frame buffer's content.
- Predictor 2 on the decoded rows (16-bit little- or big-endian for the 16-bit formats, bytes otherwise, with `decode_frame`'s byte step, so sub-byte pictures are untouched); predictor 3 changes nothing for integer formats. WhiteIsZero inverts every byte of every row (`(1 << bpp) - 1 - v` for palettes).
- Tiled files that are not DNG never reach a tile decoder in `decode_frame`: the strip loop fails on its empty first strip and the picture is the untouched frame buffer.
- Codec context: `init_image` sets the pixel format before `ff_set_dimensions`, so a packet that fails afterwards leaves the pixel format and size (the fallback parameters), or the pixel format alone when the size is invalid; the CLI's filter graph then fails at EOF with "Invalid size 0x0" (EINVAL, 234, or 69 past the error rate).

## Pictures, frame buffers and decoder state

- The first picture of a stream is decoded into a freshly pooled, zeroed buffer (`av_buffer_allocz`), so rows a strip failure or a tiled layout leaves unwritten are zero, and palette entries past a generated grey palette are zero. Later pictures reuse pooled buffers, and which one depends on Native's frame threads, so a later picture with unwritten rows, or with a generated grey palette after a larger palette was written, is refused.
- `TiffContext` keeps most tag values across packets (palette, planar configuration, predictor, strip and tile fields, resolution, SubIFD) and each Native frame thread keeps its own copy. A picture after the first is decoded twice, with the stateful context and with a fresh one; if the outcomes differ the command is refused.
- Stream copy uses only the codec parameters, which `avformat_find_stream_info` computes with one thread from the same sequential state, so these checks do not apply to it.
- An IFD0 Orientation other than 1 is attached as a display matrix that the CLI's autorotation applies: refused unless `-noautorotate` is given.

## Inputs and routing

- `tiff_pipe`: `-f tiff_pipe`, or an undeclared input whose first four bytes are `II*\0` or `MM\0*` (score 51, above image2's 50 for a `.tif` name). `.tif`/`.tiff` names are probed right after the WebP route; other names from the dispatcher's accepted reader after the WebP probe. The whole input is one packet, so a concatenation decodes as its first file. Options: `-framerate`, `-c:v tiff`, `-autorotate`/`-noautorotate`; `-frame_size`, `-loop`, `-pixel_format`, `-video_size` and the decoder options are refused.
- A `.tif`/`.tiff` name whose content `tiff_probe` does not claim and that carries no other known signature is refused (Native tries image2 with the tiff decoder, or whichever demuxer probe outranks it); `-f image2` decodes it with the tiff decoder.
- image2: `-f image2` with a `.tif`/`.tiff` name or `-c:v tiff`, and numbered patterns (`img%03d.tif`), one file per packet.
- Outputs of decoded pictures: rawvideo (cfr), framecrc/framemd5 (vfr), `-frames:v`, `-map 0:v`, `-bitexact`, and stream copy to framecrc/framemd5/rawvideo/image2pipe. Every picture is decoded once before the output is opened, so refusals come first.
- Decode errors count towards `-max_error_rate` and stop at the first one under `-xerror`; with no decoded picture the output is empty or carries the fallback parameters, as for the other image2 decoders.

## Encoder

- The declared rawvideo path: `-c:v tiff`, image2 outputs named `.tif`/`.tiff` (single files with `-update`/`-frames:v 1`, numbered sequences, `-start_number`, `-frame_pts`), `-f image2pipe -c:v tiff`, and framecrc/framemd5 listings with codec id `tiff`. Encoding is synchronized like the other image encoders (cfr for image2/image2pipe, vfr for the listings).
- Options: `-compression_algo` (packbits by default, raw, lzw; numbers and expressions over the constants and default/max/min/none/all, out-of-range values fail with ERANGE 222 before any output), `-dpi` (1..65536), `-aspect` (the YResolution entry is `dpi * sar`, reduced), `-bitexact` (no Software entry). `deflate` is refused: the reference build has no zlib and its encoder fails with ENOSYS. Other in-range values are refused (Native fails in `encode_strip`). `-threads` above 64 with frame threading fails with 234 as Native's frame thread encoder does.
- Layout: the header, the strips (one LZW strip for the whole picture, otherwise about 8 KiB per strip, rounded to the vertical chroma subsampling), the out-of-line values in `add_entry` order (BitsPerSample, the strip tables, the resolutions, the Software string, the colour map, ReferenceBlackWhite), then the directory; entries inline in the value field otherwise; the packet buffer of `height * bytes_per_row * 2 + height * 4 + 16384` bytes bounds PackBits and LZW.
- Formats: rgb24, rgba, gray, ya8, gray16le, monob, monow, pal8 (the colour map from the palette times 257), yuv420p, yuv422p, yuv444p (YCbCr blocks with repeated edge samples, YCbCrSubSampling and ReferenceBlackWhite); rgb48le, rgba64le, ya16le and gray16le from their big-endian rawvideo twins (the encoder swaps the bytes, as the unscaled bswap conversion would); and the other layouts the pinned binary negotiates through the scaler (bgr24, the 32-bit orders, rgb0 variants, the 8-bit and 16-bit packed RGB layouts to rgb24, yuva420p to rgba, nv12/nv21 to yuv420p, gbrp to rgb24, gray10le to gray16le). The pick was probed on the pinned binary for every rawvideo layout the port decodes; layouts whose pick needs an unported conversion (10/12/16-bit YUV to rgb48le) are refused. Filters (`-vf`) and `-pix_fmt` go through the existing filter and scaler plans.

## Refusals

Refused before any output, with the reason in the message: JPEG (old and new) and CCITT (RLE, G3, G4) compression, CMYK, YCbCr, CFA/LinearRaw, DNG and CinemaDNG tags, GeoTIFF directories, floating point samples, the IFD0 Orientation under autorotation, later pictures that depend on decoder state or on reused frame buffers, format changes inside a sequence, filters and other outputs for decoded TIFF input, image2 input re-encoded to TIFF, the deflate encoder and unsupported compression values.

## Fixtures

`tests/fixtures/tiff/` holds files written by libtiff 4.7.2's `tiffcp` from pictures the reference encoder wrote (big-endian, LZW with and without predictor 2, PackBits, 3 rows per strip, planar, 16x16 tiles, fill order 2) plus the reference encoder's own files; `generate.mjs` rewrites them and `manifest.json` pins their descriptions, sizes and SHA-256. Layouts `tiffcp` does not write are assembled at test time by `tests/helpers/tiff-synth.ts` (naive PackBits and LZW encoders, explicit entries).

## Tests

- `tests/unit/tiff.test.ts`: the TIFF LZW decoder and encoder against a naive string-table decoder and a naive encoder, PackBits against a restated `rle.c` scan and a naive decoder, the encoder's entries, strips, palette, YCbCr packing and resolution against an independent reader, the option parser and format picks, the decoder's palettes, inversion, predictors, planar order, 12-bit unpacking, aspect ratio, statuses, refusals, partial pictures, codec context and budgets, the tiff_pipe packet, CLI routing and refusals.
- `tests/differential/tiff-decoder.test.ts`, byte-exact against the pinned Native ffmpeg: every fixture to framemd5; rawvideo, framecrc, the declared and probed tiff_pipe, stream copy; image2 single files and sequences; synthesized sub-byte palettes and grey, WhiteIsZero, 12-bit grey, planar 16-bit, predictors, resolutions, SubIFDs; broken files (statuses, partial first pictures, tiles, `-xerror`, `-max_error_rate`, failed sequences); the refusals; the Node CLI launcher.
- `tests/differential/tiff-encoder.test.ts`, byte-exact against the pinned Native ffmpeg: every direct format with each compression at three sizes and two contents, the negotiated formats, image2 files and sequences, image2pipe and listings with the options, option errors, the refusals, a decode round trip and the Node CLI launcher.
- `tests/differential/image2-demuxer.test.ts` compares a broken `.tif` sequence with Native instead of expecting a refusal.
