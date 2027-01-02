# DPX decoder, encoder and dpx_pipe demuxer

This ports the DPX (SMPTE 268M) image codec of the pinned FFmpeg 9.0.2 (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) and its pipe demuxer, scoped to the pixel formats the tree already stores:

- `libavcodec/dpx.c`: `decode_frame`, `read16`/`read32`, `read10in32` and `unpack_frame` for 8-bit rows and 10-bit packed RGB
- `libavcodec/dpxenc.c`: `encode_init`, `encode_frame`, `encode_gbrp10`
- `libavcodec/dpx.h`: the transfer and colorimetric codes
- `libavformat/img2dec.c`: `dpx_probe` and the `dpx_pipe` demuxer; the `.dpx` tag of `libavformat/img2.c` (already mapped) routes image2 files and sequences to the decoder and image2 outputs to the encoder

Notices: `packages/avcodec/NOTICE-DPX`, `packages/containers/NOTICE-IMAGE-PIPES`, `packages/avformat/NOTICE-IMAGE-PIPES`, `packages/avformat/NOTICE-IMAGE-CODEC-ENCODERS`, `packages/avformat/NOTICE-V210`.

Capabilities, all `partial`: `codec.dpx`, `decoder.dpx`, `encoder.dpx`, `demuxer.dpx_pipe`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/dpx.ts` | `createDpxDecoder` (an `ImageCodecDecoder`), `encodeDpx`, `dpxPacketBytes`, the format lists. |
| `packages/avcodec/src/image-codec.ts` | Shared still-image shapes; `ImageCodecDecodeError` gains the `EPERM` status (a bare `-1`), `imageCodecPlaneRows` the `abgr` and `gbrp10le` layouts. |
| `packages/containers/src/image-pipe.ts` | `dpxProbeScore` and `dpx_pipe` packets (the whole input as one packet). |
| `packages/avformat/src/image-codec-input.ts` | `-f dpx_pipe`, undeclared `.dpx` names and DPX content under other names; the image probes read the 2048-byte `PROBE_BUF_MIN` head in budget-sized chunks (`dpx_probe` needs 0x30C bytes). |
| `packages/avformat/src/image2-input.ts` | The `dpx` decoder of the image2 input pipeline (prescan before output, statuses, fallback parameters). |
| `packages/avformat/src/image-codec-output.ts`, `raw-video.ts` | The 8-bit encoder on the declared rawvideo path: the negotiated format, `-flags`, the packet budget. |
| `packages/avformat/src/packed-ten-bit-video.ts` | The `gbrp10le` encoder route (rawvideo, framecrc, image2 files and sequences, image2pipe). |

## Decoder

- Header: packets of 1634 bytes or less fail (`INVALIDDATA`); the magic read big-endian selects the byte order (`SDPX` big, `XPDS` little); a data offset at or past the packet end fails; unknown versions and encryption keys only warn. `ff_set_dimensions` takes the signed width and height (`EINVAL`); then the descriptor, transfer, colorimetric and bit depth bytes and the packing and encoding words. A nonzero encoding (RLE) is `PATCHWELCOME` (176), depths above 31 are `INVALIDDATA` — this rejects every 32-bit float picture before its pixel format is chosen.
- Aspect ratio: the image source header's signed values, reduced with `av_reduce` to 16 bits when both are positive (else 0/1), kept in the codec context, then checked by `ff_set_sar` (`av_image_check_sar`) once a pixel format is chosen.
- Frame rates, the SMPTE time code, the colour range and the transfer/primaries codes only annotate the frame and codec context. Native's raw outputs do not change with them (checked with film and television rates, a time code and both ranges).
- Descriptors 1/2/3/4/6 (one component), 50 (RGB), 51 (RGBA), 52 (ABGR), 100/102/103 (YUV); others are `PATCHWELCOME`. Depths 8, 10 (packing 0 fails with `-1`: exit 255 under `-xerror`), 12, 16 and 32 give the row stride; 1 and 64 are `PATCHWELCOME`, other depths `INVALIDDATA`.
- Table 3c alignment: rows padded to 32 bits when the packet holds them, rows without padding (the old encoder's files) otherwise, `Overread buffer` when neither fits. 10-bit files whose creator is `Lasergraphics Inc.` or whose input device is `Scanity` are read as unpadded.
- Pixel formats stored here: gray (8-bit descriptors 1/2/3/4/6), rgb24 (50), rgba (51), abgr (52) and gbrp10le (10-bit RGB: `read10in32`, method A for packing 1, method B for every other nonzero packing, the padding bits rotated into the later components exactly as Native, both byte orders). `Unsupported format` combinations are `PATCHWELCOME`.
- Refused before any output: pictures `dpx.c` decodes to gray10/gray12, gbrap10/gbrap12, gbrp12, gray16, rgb48, rgba64, uyvy422, yuv444p or yuva444p, until those pixel formats exist in the tree.
- `dpx.c` keeps no state between packets besides the codec context (the size and aspect ratio set before later checks fail; the pixel format only by a decoded picture). Every visible pixel is written, so pooled-buffer reuse never shows.

## Inputs and routing

- `dpx_pipe`: `-f dpx_pipe`, or an undeclared input whose head `dpx_probe` claims (51, above image2's 50 for an image name). `.dpx` names are probed with the other image names; other names from the dispatcher's accepted reader. The whole input is one packet. Options: `-framerate`, `-c:v dpx`; `-frame_size`, `-loop`, `-pixel_format`, `-video_size` and other decoders are refused.
- A `.dpx` name whose content `dpx_probe` does not claim is refused (`-f image2` decodes it with the dpx decoder).
- image2: `-f image2`, numbered patterns and `-start_number`; outputs rawvideo, framecrc/framemd5 and stream copy to framecrc/framemd5/rawvideo/image2pipe.

## Encoder

- The 1664-byte header is little-endian for every stored format (none carries `AV_PIX_FMT_FLAG_BE`): `XPDS`, header size, `V1.0`, the file size, the ditto key 1, `0xFFFFFFFF` encryption, orientation 0, one element, the size, the descriptor (6 gray, 50 rgb24/gbrp10le, 51 rgba, 52 abgr), the transfer and colorimetric codes (4 for the unspecified values of rawvideo input), the depth, packing 1 for 10-bit, the data offset and the aspect ratio. The header has no time fields. The creator field carries `Lavc63.1.102` unless `AV_CODEC_FLAG_BITEXACT` is set (`-bitexact` or `-flags +bitexact`).
- 8-bit rows are padded with zeros to 32 bits; gbrp10le pixels become one little-endian word `G << 12 | B << 2 | R << 22`, so samples with bits above the tenth overlap their neighbours as in Native.
- 8-bit routes (declared rawvideo path): gray, rgb24, rgba, abgr and the picks the pinned binary negotiates for every other stored rawvideo layout (bgr24 and the 32-bit orders, pal8, packed RGB, YUV, gbrp, ya8, mono; probed and recorded in `image-codec-output.ts`), with `-vf`, `-pix_fmt`, `-s`, `-r`, `-aspect`. Outputs: image2 `.dpx` files and sequences, image2pipe, framecrc/framemd5.
- gbrp10le route (packed 10-bit backend): rawvideo `-pix_fmt gbrp10le` input to image2 files and sequences, image2pipe, rawvideo and framecrc.
- `-flags` is parsed like the AVCodecContext flags option; values other than bitexact are refused. dpxenc.c has no private options, so `-rle` is left unused as in Native.
- Refused before output: the 16-bit and 12-bit encoder formats and the inputs Native negotiates to them (gray16, rgb48, rgba64; gray10le and yuv422p10le pick gbrp10be, yuv422p16le rgb48be), other muxers.

## Tests

- `tests/unit/dpx.test.ts`: the encoder against a naive reader written from the SMPTE 268M field layout (header fields, zeroed reserved bytes, padded rows, the 10-bit word restated with plain arithmetic), the decoder against pictures computed from synthesized files (8-bit descriptors and alignment, 10-bit methods A and B in both byte orders), the aspect ratio reduction and check, statuses and messages, the codec context of failed packets, budgets, round trips, the probe, the format picks, `-flags` and the execution paths.
- `tests/differential/dpx-decoder.test.ts`, byte-exact against the pinned Native ffmpeg: every file the reference encoder writes (through probed names, `dpx_pipe` and image2), synthesized 8-bit files of both byte orders, aligned or not, with every descriptor and header variant (aspect ratios, offsets with frame rates, time code and range, versions, encryption, codes, creator and device), 10-bit methods A/B with padding bits, packing values above 2, unpadded writers and garbage words, the errors with `-xerror` and mixed sequences, sequences, content under other names, stream copy, and the refusals. Files are assembled by `tests/helpers/dpx-synth.ts`.
- `tests/differential/dpx-encoder.test.ts`, byte-exact against the pinned Native ffmpeg: every direct 8-bit format at six sizes with and without `-bitexact`/`-flags +bitexact`, gbrp10le with in-range and garbage samples into files, framecrc, rawvideo, sequences and image2pipe, every negotiated format, sequences, filters, `-aspect`, `-flags` values, the refusals, a round trip through the port's decoder and the Node CLI launcher.
