# ProRes decoder (MOV input)

This ports the pinned FFmpeg 9.0.2 `prores` decoder (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for ProRes 422 (Proxy, LT, Standard, HQ) and 4444/4444 XQ without alpha, read from MOV/MP4 files:

- `libavcodec/proresdec.c`, `proresdec.h`: the frame header, the picture header and slice index, the entropy decoding, the slices and the field pictures
- `libavcodec/proresdsp.c` with `libavcodec/simple_idct_template.c`: the C inverse transform (10-bit with `EXTRA_SHIFT`, 12-bit) and the pixel clip
- `libavcodec/proresdata.c`: the progressive and interlaced scans
- `libavcodec/get_bits.h`: the checked bit reader
- `libavformat/isom_tags.c`: the six ProRes sample entry fourccs; `libavformat/mov.c`: `mov_read_pasp` and the stream sample aspect ratio

Notices: `packages/avcodec/NOTICE-PRORES-DECODER`, `packages/avformat/NOTICE-PRORES-MOV`.

Capabilities, both `partial`: `decoder.prores`, `codec.prores`. `demuxer.mov` lists the tests and notes the ProRes sample entries.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/prores/decoder.ts` | `ProresDecoder` (`decode(packet)` returns the cropped frame), `ProresDecodeError` (kinds `packet`, `slice`, `unsupported`), `PRORES_CODEC_TAGS`, `PRORES_PROFILE_NAMES`. |
| `packages/avcodec/src/prores/idct.ts` | `proresIdct`, `proresIdctPut`, `PRORES_IDCT_10`, `PRORES_IDCT_12`. |
| `packages/avcodec/src/prores/tables.ts` | Scans and codebooks. |
| `packages/avformat/src/prores-mov.ts` | `routeProresMov`: the MOV/MP4 route, the option checks, the two decoding passes and the rawvideo/framecrc/framemd5 output. |
| `packages/avformat/src/index.ts` | Calls `routeProresMov` after the IVF/VP8 route. |
| `packages/avutil/src/pixel-layout.ts` | Adds the `yuv422p12le` and `yuv444p12le` layouts. |

## Decoder

- `decode_init`: `ap4h` and `ap4x` decode at 12 bits, every other tag at 10 bits. The pixel format is `yuv444p*` when bits 6-7 of frame header byte 12 are both set, `yuv422p*` otherwise.
- Frame header:
  - the size and version checks (version above 1 is an error)
  - the dimensions (a change goes through `ff_set_dimensions`)
  - `frame_type`: 0 progressive, 1 top field first, 2 bottom field first. The reserved value 3 decodes like 2, because only 1 sets `TOP_FIELD_FIRST`.
  - the alpha nibble (above 2 is an error)
  - the colour bytes
  - the luma and chroma matrices. Without the chroma flag the chroma matrix copies the luma matrix; without the luma flag the luma matrix is flat 4. The permutation is the identity (`FF_IDCT_PERM_NONE`).
  - The returned header size, not the matrices, positions the picture header.
- Picture header:
  - The slice count is recomputed as QuickTime does: `mb_height * ((mb_width >> log2) + popcount(mb_width & (slice_width - 1)))`. `mb_height` counts 32-line rows for field pictures.
  - Slices shrink by halving at the right edge of each row.
  - Sizes below 6 bytes, slices past the packet and a wrong macroblock total are errors.
- Bit reader:
  - the big-endian checked `GetBitContext` over the packet followed by the 64 zero padding bytes
  - `UPDATE_CACHE_32` reads `AV_RB64` at `index >> 3`
  - `SKIP_BITS` shifts the 32-bit cache, `LAST_SKIP_BITS` only advances the index, and the index is clamped to `size_in_bits + 8`
  - A plane's codewords read on into the following bytes of the packet, as in C.
- `DECODE_CODEWORD`:
  - Rice codes for `q <= switch_bits`, exp-Golomb codes above
  - lengths above 31 bits are errors
  - unsigned 32-bit arithmetic
- `decode_dc_coeffs`: the first DC with codebook `0xB8`, then the parity-signed differences with the adaptive `dc_codebook`. The values are `int` and the stores `int16_t`.
- `decode_ac_coeffs`:
  - run/level pairs with `run_to_cb`/`lev_to_cb`, at positions interleaved across the slice's blocks
  - positions past the last coefficient are errors (`ac tex damaged`)
  - Coefficients are stored as `int16_t`.
  - The loop ends when no bits are left, or when fewer than 32 remain and are all zero. That test reads the cache *as left by the previous level and sign*: shifted, not refilled, so data past the shifted window is not seen. The port keeps that cache. A differential test with trailing bits after the coefficients fails with a refilled cache.
- `decode_slice_thread`:
  - the slice header: size, quantiser clipped to 1..224 and expanded as `(q - 96) << 2` above 128, Y and U sizes, and an explicit V size when the header is at least 8 bytes
  - the int16 scaled matrices. `qmat * qscale` wraps, for example 84 × 512.
  - luma blocks in raster order within each macroblock; chroma blocks down each 8-wide column (two for 4:2:2, four for 4:4:4)
  - an empty chroma scan decodes as zero coefficients (flat grey)
- Transform (`prores_idct_10`/`_12`): dequantise in place (int16), eight `idctRowCondDC` passes, +8192 on the first row, then eight `idctSparseCol` passes, and clip to [4, 1019] or [4, 4091].
  - 10-bit uses `ROW_SHIFT` 13 + extra shift 2 and `COL_SHIFT` 18. 12-bit uses the 12-bit weights with `ROW_SHIFT` 16 and `COL_SHIFT` 17.
  - The `HAVE_FAST_64BIT` DC-only row shortcut is `(dc + 1) >> 1` at both depths. At 12 bits this differs from the full butterfly, because W4 is 32767.
  - Sums wrap as the unsigned `SUINT`.
  - The pinned builds run this C code: aarch64 has no ProRes assembly, and the linux-x64 pin is built with `--disable-x86asm`.
- Field pictures:
  - The first picture goes to the even rows for top field first and to the odd rows otherwise, and the second picture fills the other field.
  - A second picture is read only while bytes remain after the first picture's `pic_data_size`.
- Errors, as `ProresDecodeError` kinds:
  - `packet`: every slice fails, or the header is rejected. Native drops the packet.
  - `slice`: some slices fail, so Native outputs the frame with those slices partly written and `decode_error_flags` set. Also raised for an interlaced frame with a single field, where the other field stays unwritten in Native's pooled buffer.
  - `unsupported`: alpha.
- Slices write disjoint macroblocks, so slice and frame threading do not change Native's output.

## Route

- Input:
  - a declared `mov`/`mp4`/`m4a`/`3gp`/`3g2`/`mj2` input, or an undeclared input whose first box is `ftyp`
  - opened with the existing mov demuxer port
  - whose video track has a ProRes sample entry (`apch`, `apcn`, `apcs`, `apco`, `ap4h`, `ap4x`)
  - Other files and commands return `null` and continue to the other routes.
- Outputs:
  - `-f rawvideo` (or an undeclared `.yuv` name), written as cfr
  - `-f framecrc` and `-f framemd5`, written as vfr
  - with the default or `rawvideo` encoder
- Passes: every packet is decoded once before the output is opened, which fixes the size, format and refusals. The second pass decodes again while writing (ProRes is intra-only).
- Timing:
  - The frames keep the sample pts and durations, shifted by the demuxer `ts_offset` (the format start time, so an empty edit moves them).
  - The frame rate is `av_guess_frame_rate`: mov.c's constant-stts `r_frame_rate` or `ff_rfps_calculate`, through the shared MOV rate probe.
  - The output clock and `video_sync_process` are shared with the other decoders.
- Sample aspect ratio: the `pasp` spacing reduced, else the track header display size against the sample entry size (`mov_read_trak`), applied by `sar_override`.
- Accepted options:
  - `-frames:v`/`-vframes`
  - `-pix_fmt` equal to the decoded format
  - one `-map` selecting the ProRes track (`0:v`, `0:<index>`, or `0` when the other streams are disabled)
  - `-an`/`-sn`/`-dn`, `-bitexact`
  - `-c:v prores` on the input
  - `-threads`/`-thread_type`

## Refusals

Refused before any output, with the reason in the message:
- alpha planes (`alpha_info` 1 or 2, the `yuva422p*`/`yuva444p*` formats)
- decoder options: `-flags` (including `gray`), `-flags2`, `-idct`, `-lowres`, `-skip_frame`, hardware acceleration. `-skip_alpha` is rejected by the option parser.
- `-c:v prores_raw` and other decoders on the input
- damaged data (the `packet` and `slice` kinds above), and an interlaced frame with a single field
- size or pixel format changes between frames
- filters, scaling, pixel conversion, `-ss`/`-t`/`-to`, `-filter_complex`, other encoders
- sample entry boxes other than `fiel`, `pasp`, `colr`, `btrt`, `gama`. `clap` is among them: Native crops the frames.
- non-identity track matrices (Native rotates or flips the frames)
- edit lists that discard samples, composition offsets, samples without timestamps, several video tracks
- an audio track that the `framecrc`/`framemd5` muxers would map automatically (use `-an` or `-map 0:v`), more than one `-map`, and maps that select other streams
- `-vn` when a non-video track would still reach the output: the audio track auto-mapped by `framecrc`/`framemd5`, or `-map 0` without `-an`. Native encodes that audio and succeeds. When no stream is left (`rawvideo`, which has no default audio encoder, `-an`, a video map, or no other track), the port returns Native's "Output file does not contain any stream" (exit 234).
- `-fps_mode` (Native accepts it; only the default video sync is ported). `-vsync` is rejected by the option parser, as in Native 9.0.2.

One exception: a `-fps_mode` command that the MP4 H.264 route claims (a `mov`/`mp4` input, declared or named `.mov`/`.mp4`, to `rawvideo` or `framecrc`) is left to that route without opening the input, because that route checks its codec module and budget reservation before any I/O. Such commands get that route's message, for example "H264 codec module is not configured", rather than a ProRes one. They still fail before any output.

### MOV files the shared demuxer does not read

These files fail in the shared MOV demuxer port (`packages/containers/src/mp4`) before the ProRes route sees the track. No output is opened, but the message comes from whichever route claims the file next, so it does not name ProRes. Native decodes both (tested with `prores_ks` files in `tests/differential/prores-decoder.test.ts`).
- a QuickTime timecode (`tmcd`) track, which the mov muxer writes for `-timecode` and which camera and editor files often carry: "MP4 track handler is not implemented", or "H264 codec module is not configured" with `-f rawvideo`
- AAC or other audio in a versioned QuickTime sound sample entry: "Versioned MP4 audio sample entries are not implemented", even with `-an`, or "H264 codec module is not configured" with `-f rawvideo`

Of the audio tracks, only the unversioned entries the demuxer port reads (such as the PCM in `audio.mov`) can sit beside the ProRes track.

ProRes encoding (`prores`, `prores_aw`, `prores_ks`) and `prores_raw` are out of scope.

## Fixtures

`tests/fixtures/prores/` holds 28 MOV files encoded from lavfi sources by the pinned reference. Two use `prores_aw`, the rest `prores_ks`, and all are written by its mov muxer with `-bitexact`. `generate.mjs` holds the commands, which are deterministic thanks to seeded noise, and `manifest.json` pins the sizes and SHA-256. The tests need no encoder. The files cover:
- the six profiles
- 93x37, 33x17 and 1x1 pictures
- 15-macroblock rows split 8+4+2+1, and 1-, 2- and 4-macroblock slices
- heavy noise pushing the quantiser to 128, a forced quantiser of 1, and flat (`quant_mat default`) matrices
- interlaced top/bottom field first, including 4444 XQ
- `prores_aw` 422 and 4444
- `apcn`-tagged 4:4:4 (`yuv444p10le`) and `ap4h`-tagged 4:2:2 (`yuv422p12le`), remuxed with `-tag:v`
- a 16:9 display aspect, a 0.5 s start offset, variable frame gaps
- a PCM audio track
- a 16-bit alpha stream (refused)

`tests/helpers/prores-synth.ts` writes ProRes frames from chosen coefficients with its own restatement of the syntax and entropy coding, and wraps them in a minimal QuickTime file. It also restates the decoded picture with a matrix-form transform.

## Tests

- `tests/unit/prores-decoder.test.ts`:
  - the transform against the matrix-form restatement at both depths, and against a BigInt restatement on overflowing values
  - synthesized frames against the restated reconstruction in every format: interlaced, frame type 3, quantisers 0-255, explicit V sizes, large coefficients
  - the slice layout, empty chroma scans, and each error kind and message
  - the depth selection, the manifest hashes
  - the CLI route: rawvideo of a synthesized MOV, the refusals, the accepted options
- `tests/differential/prores-decoder.test.ts`, byte-exact against the pinned Native ffmpeg:
  - every decodable fixture to framemd5 and rawvideo, and six to framecrc
  - the accepted options: limits, thread options, declared formats, `-c:v prores`, `-pix_fmt`, maps, audio left out
  - patched headers: flat, luma-only and chroma-only matrices, quantisers 0/129/160/200/224/255 and per-slice values, version 1, frame type 3, swapped field order, colour bytes
  - eight synthesized streams over every pixel format and several time bases
  - trailing bits after the coefficients: either matching output, or Native's reported damage refused by the port
  - empty chroma scans, `pasp` and track-header aspect ratios
  - `-vn` with and without a stream left, `-fps_mode`, the other refusals, timecode and AAC files the demuxer port does not read, and the Node CLI launcher
