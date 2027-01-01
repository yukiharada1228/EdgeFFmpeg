# MPEG-1/MPEG-2 video decoder and the raw mpegvideo demuxer

This ports the C paths of the pinned FFmpeg 9.0.2 `mpeg1video`/`mpeg2video` decoders (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for 4:2:0 frame pictures:

- `libavcodec/mpeg12dec.c`: the macroblock, block and motion vector decoding, the sequence/GOP/picture headers and extensions, `mpeg_decode_postinit`, `mpeg_field_start`, `mpeg_decode_slice`, `slice_end`, `decode_chunks`, `mpeg_decode_frame` and the TMPGEXS test of `mpeg_decode_user_data`
- `libavcodec/mpeg12.c`: the VLC tables (`ff_init_2d_vlc_rl`) and `ff_mpeg1_decode_block_intra`
- `libavcodec/mpegvideo_dec.c`, `mpegvideo_motion.c`, `mpegvideo.c`: reference handling with the grey dummy picture, reconstruction for `FMT_MPEG1`, 16x16 and field motion compensation inside frame pictures
- `libavcodec/mpegvideo_parser.c`: the frame split of `mpeg1_find_frame_end`
- `libavformat/mpegvideodec.c`: `mpegvideo_probe` and the raw demuxer

Notices: `packages/avcodec/NOTICE-MPEG12-DECODER`, `packages/avformat/NOTICE-MPEG12-DECODER`.

Capabilities, all `partial`: `decoder.mpeg1video`, `decoder.mpeg2video`, `codec.mpeg1video`, `codec.mpeg2video`, `demuxer.mpegvideo`.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/mpeg12/decoder.ts` | `Mpeg12VideoDecoder` (`decode(packet)`, `flush()`), `splitMpeg12Frames` (the parser split) and `findStartCode` (`avpriv_find_start_code`). |
| `packages/avcodec/src/mpeg12/vlc.ts` | The unchecked big-endian `BitReader` and the decoding VLCs flattened to single lookups (`FlatVlc`, `RlVlc`). |
| `packages/avcodec/src/mpeg12/tables.ts` | Adds the flat non-intra matrix, `ff_mpeg2_non_linear_qscale` and `ff_alternate_vertical_scan` to the encoder's tables. |
| `packages/avformat/src/mpeg-video-input.ts` | `mpegVideoProbe`, the raw/MPEG-TS/Matroska input routes, the validation pass, the lazily decoded rawvideo stream and the option checks. |
| `packages/avformat/src/index.ts` | Routes `-f mpegvideo`, probed `.m1v`/`.m2v`/`.mpv` names, and MPEG-TS/Matroska inputs with MPEG video decoded to rawvideo, framecrc or framemd5. |

The IDCTs are the ones the MJPEG decoder and the MPEG encoders already use: `ff_simple_idct_put/add_neon` with the PARTTRANS permutation (what `ff_idctdsp_init_aarch64` installs for `-idct auto` on darwin-arm64), or the C simple IDCT for `-idct simple` and `-cpuflags 0`. The half-pel kernels are the C `hpeldsp` ones (the NEON versions are bit-exact with them).

## Decoder

- Dequantisation happens while the blocks are read, as in `mpeg12dec.c`: MPEG-1 oddification, MPEG-2 mismatch control on coefficient 63, `intra_dc_precision` 0..3, linear and non-linear `q_scale_type`, both intra VLC tables, zigzag and alternate scan, the default and loaded (sequence and quant matrix extension) matrices. Coefficients are stored as int16 like the C `block` array.
- Motion vectors: `mpeg_decode_motion` with the sign extension to `5 + f_code - 1` bits, MPEG-1 `full_pel`, concealment vectors (parsed only), skipped macroblocks (P: zero vector; B: previous vectors and direction).
- Frame pictures of interlaced MPEG-2 sequences: `frame_pred_frame_dct` 0 with interlaced DCT (doubled line size) and field prediction (`MT_FIELD`, two `mpeg_motion_field` calls per direction); `mb_height` rounds to 32 lines for interlaced sequences.
- Vectors outside the 16-aligned reference (where Native logs "MPEG motion vector out of boundary" and leaves the block unpredicted) raise a decode error.
- References: `last`/`next` rotate on I and P pictures. Without `low_delay`, I and P pictures are output when the next reference arrives and the last one on `flush()`; B pictures are output at once. A P picture without a reference gets the grey (0x80) dummy, open-GOP B pictures without a forward reference and P pictures before sync are skipped and counted in `skippedPictures`.
- Frame metadata: picture type, key flag, `top_field_first`, `interlaced` and `repeat_pict` (`mpeg_field_start`), the GOP time code of the output packet, the coded picture number.
- User data (`mpeg_decode_user_data`): a `\0TMPGEXS\0` signature at any of the first 20 positions of a user data chunk whose remaining packet exceeds 29 bytes sets the sticky `tmpgexs` flag. From then on every picture start code forces `intra_dc_precision` 3 and `intra_matrix[0]` 1 like `decode_chunks`, which changes the MPEG-1 intra DC reconstruction. The DTG active format, JP3D stereo3d and closed caption user data only produce frame side data, which the decoder does not export, so they are skipped.
- A sequence header `frame_rate_index` of 0, 14 or 15 is replaced by index 1 (23.976 fps) as `mpeg1_decode_sequence` does, and `invalidFrameRateIndex` is set.
- Stream information (`mpeg_decode_postinit`): the MPEG-1 aspect (`av_d2q(ff_mpeg1_aspect, 255)` inverted), the MPEG-2 aspect divided by the picture size (or the pan-scan size when the display aspect is 4:3 or 16:9), `av_image_check_sar`, the MPEG-2 frame rate with its extension reduced to `1 << 30`, `has_b_frames`, bit rates, chroma location, the colour description.

Refused with `Mpeg12UnsupportedError`: field pictures (`picture_structure` other than frame), dual-prime and 16x8 prediction, 4:2:2 and 4:4:4 chroma, the sequence scalable and picture spatial/temporal scalable extensions, MPEG-1 D-pictures, m704 alpha, sequence parameter changes inside a stream, pictures above the budget. Damaged data (invalid codes, `ac-tex damaged`, missing macroblocks, overreads, end mismatches, the `mpeg_field_start` minimum packet size) raises `Mpeg12DecodeError`: Native would log it and conceal.

## Inputs and routing

- Raw elementary streams: `-f mpegvideo`, or one undeclared input named `.m1v`, `.m2v` or `.mpv` whose head `mpegvideo_probe` accepts (51 for several pictures, 25 for one, retried on 1 MiB like `av_probe_input_buffer2`) and the MPEG-TS probe does not outscore. The stream is split into parser frames.
- MPEG-TS: an undeclared or `-f mpegts` input whose program carries one MPEG-1/2 video stream (stream types 0x01/0x02), decoded to rawvideo, framecrc or framemd5. The PES payloads are concatenated and split again by the parser.
- Matroska: an undeclared or `-f matroska` input with one `V_MPEG1`/`V_MPEG2` track (CodecPrivate decoded first as extradata). The display size gives the stream sample aspect ratio, which `ffmpeg_dec.c`'s `sar_override` puts on every frame.
- Other streams in the container are refused unless `-an` drops them (audio).

Every packet is decoded once before any output is opened. That pass surfaces the refusals and fixes the picture count and the output clock. The decoded pictures then form a lazily decoded virtual rawvideo file that the declared rawvideo backend writes, at the decoder's frame rate and with its sample aspect ratio, like `rawdec.c` frames. Native's framemd5/rawvideo timestamps for these streams are the constant-rate sequence 0, 1, 2, … in `1/frame_rate`. The route refuses what would make them differ:
- container timestamps that are not that constant-rate sequence, or packets that are not one picture each
- `repeat_first_field` pictures (soft telecine)
- skipped pictures (open-GOP starts)
- an MPEG-2 sequence header with `frame_rate_index` 0, 14 or 15: the mpegvideo parser then reports a 0/0 frame rate and Native's output clock comes from avformat's frame rate guess (a `4/99` time base for the raw demuxer), not the decoder's substituted 23.976 fps. MPEG-1 streams with these indices decode at 23.976 fps like Native.

Outputs: `-f rawvideo`/`.yuv`, `-f framecrc`, `-f framemd5`, with `-frames:v`, `-t`, `-bitexact`, `-an`. `-idct` (auto, simple family, simpleneon) and `-cpuflags 0` select the IDCT. On the linux-x64 profile, `-idct auto` would use the unported SSE2 IDCT, so it is refused there; `-cpuflags 0` and `-idct simple` give the C path.

Refused before any output: stream copy, filters, scaling and pixel format conversion (the rawvideo stream would not carry the decoder's chroma location and colour description), other encoders, input seeking and time selection, `-filter_complex`, several MPEG video streams. `-flags2 showall` and hardware acceleration are not accepted by the option parser.

## Tests

- `tests/unit/mpeg12-video-decoder.test.ts`:
  - VLC decoding against a brute-force prefix search of the code tables, including the AC escape and end-of-block entries and the invalid-code behaviour
  - the bit reader against the C semantics (`get_xbits`, signed peeks, zero padding, negative bits left)
  - `splitMpeg12Frames` against a naive restatement: frames start at picture start codes, moved back over the sequence, GOP and user data headers before them. Also against the encoder's own packets.
  - `mpegVideoProbe` scores
  - intra pictures compared with an independent naive MPEG-1 decoder that uses a floating-point IDCT, for both IDCTs
  - P/B pictures of both codecs close to the source, in display order with the encoder's picture types
  - odd-size cropping, the MPEG-2 aspect and frame rate
  - `repeat_pict`/`top_field_first` from patched picture coding extensions
  - the refusals and decode errors, and the open-GOP skip count
  - the TMPGEXS signature on a flat intra picture against the naive restatement `128 + (plain - 128) / 8`, the 20-position search window, and the `frame_rate_index` substitution flag
- `tests/differential/mpeg12-video-decoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg:
  - 33 raw MPEG-2 clips: five sources; GOP, B-frame and quantiser variants; `intra_vlc`, alternate scan, the non-linear quantiser, `-dc` 9..11; `+ildct`/`+ilme` interlaced DCT and field prediction
  - 16 raw MPEG-1 clips with every aspect code and the MPEG-1 frame rates
  - 19 frame-rate and aspect clips, including frame rate extensions and the sequence display extension
  - rawvideo/framecrc/frame-limit/`-f mpegvideo`/IDCT/`-cpuflags 0` commands, and six MPEG-TS and Matroska files decoded with undeclared and declared formats
  - seven files written by the port's own encoder (raw, MPEG-TS, Matroska)
  - five clips with a TMPGEXS user data chunk before the GOP header (MPEG-1 and MPEG-2, signature offsets 0, 7, 19 and the ignored offset 20)
  - MPEG-2 clips with `frame_rate_index` patched to 0, 14 and 15 (refused) and MPEG-1 clips with the same patches (byte-exact)
  - ten refusals, including 4:2:2, an open-GOP cut, a truncated stream and the linux-x64 profile
  - the Node CLI launcher
