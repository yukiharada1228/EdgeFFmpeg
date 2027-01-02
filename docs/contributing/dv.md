# DV video decoder and the raw DV demuxer

This ports the pinned FFmpeg 9.0.2 `dvvideo` decoder and the raw `dv` demuxer (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`). It covers every profile in `dv_profiles`: DV25 525/60 4:1:1 (NTSC), DV25 625/50 4:2:0 (PAL), DVCPRO25 625/50 4:1:1, DVCPRO50 4:2:2 in 525/60 and 625/50, the IEC 61883-5 625/50 profile, and DVCPRO HD 1080i60 (1280x1080), 1080i50 (1440x1080), 720p60 and 720p50. The embedded PCM audio comes out as Native's `pcm_s16le` streams.

- `libavcodec/dvdec.c`: `dv_init_static`, `dv_init_weight_tables`, `dv_decode_ac`, `bit_copy`, `dv_decode_video_segment`, `dv100_idct_put_last_row_field_luma/_chroma`, `put_block_8x4`, `dvvideo_decode_frame`
- `libavcodec/dv.c`, `dv_internal.h`: `dv_calc_mb_coordinates`, `ff_dv_init_dynamic_tables`, `dv_work_pool_size`, `dv_calculate_mb_xy`
- `libavcodec/dv_profile.c`, `dv.h`: `dv_profiles`, the audio shuffle tables, `ff_dv_frame_profile`
- `libavcodec/dvdata.c`: the 2-4-8 zigzag, the quantiser shifts and offsets, the run/level code tables
- `libavcodec/simple_idct.c`: `ff_simple_idct248_put` (the 2-4-8 IDCT)
- `libavformat/dv.c`: `dv_probe`, `dv_read_header`, `dv_read_packet`, `avpriv_dv_produce_packet`, `avpriv_dv_get_packet`, `dv_extract_pack`, `dv_extract_audio_info`, `dv_extract_audio`, `dv_audio_12to16`, `dv_extract_video_info`

Notices: `packages/avcodec/NOTICE-DV`, `packages/containers/NOTICE-DV`, `packages/avformat/NOTICE-DV`.

Capabilities, all three `partial`: `decoder.dvvideo`, `codec.dvvideo`, `demuxer.dv`. The SD 4:2:0/4:2:2 encoder (`encoder.dvvideo`) and the muxer (`muxer.dv`) are described in [DV video encoder and the raw DV muxer](dv-encoder-muxer.md).

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/dv/tables.ts` | The `dvdata.c` tables and the `dvdec.c` inverse weights (DV25 8x8 and 2-4-8, the DV100 1080 and 720 luma/chroma weights, `dv100_qstep`). |
| `packages/avcodec/src/dv/profile.ts` | `DV_PROFILES`, `dvFrameProfile` (`ff_dv_frame_profile`), the work chunks with their macroblock coordinates (`dvWorkChunks`, `dvWorkPoolSize`, `dvMbXY`). |
| `packages/avcodec/src/dv/idct.ts` | `simpleIdct248Put` and the choice of 8x8 put IDCT and coefficient permutation. |
| `packages/avcodec/src/dv/decoder.ts` | `DvVideoDecoder` (`decode(packet)` returns one frame, or throws `DvDecodeError`) and `dvRunLevelVlc`. |
| `packages/avcodec/src/mjpeg-idct.ts` | Exports the C row pass `simpleIdctRowCondDc`, which the 2-4-8 IDCT shares with the simple IDCT. |
| `packages/containers/src/dv/demux.ts` | `dvProbe`, `readDvHeader`, `DvDemuxer` (the packets in `av_read_frame` order), the audio extraction helpers. |
| `packages/avformat/src/dv-input.ts` | `routeDvInput`: probing, options, stream selection, the two passes, frame limits and interleaving. |
| `packages/avformat/src/index.ts` | Routes `-f dv` and probed DV inputs, just before the IVF/VP8 route. |

## Decoder

- Profiles: `ff_dv_frame_profile` runs on every packet, including the special cases: the APT bit for 4:1:1 PAL, dsf 0 frames with the PAL flag when the buffer is a whole PAL frame, the previous profile for frames of its size, and QuickTime 3's `0x3f`/`0xff` header. The codec-tag SL25 case cannot happen without a container. The frame must be at least the profile's frame size.
- The run/level VLC follows `dv_init_static`. Each code with a nonzero level becomes two codes one bit longer (+level, -level). The codes are assigned in table order, like `ff_vlc_init_from_lengths`, and the stored run is run + 1, so the end-of-block code moves the position past 127. The code is complete. The port uses one 16-bit lookup, which decodes the same codes as the two-level table. The lookup stores the bits `dv_decode_ac` consumes, which is not always the code length. Native's table has `TEX_VLC_BITS` = 10 first-level bits, and for a second-level entry it uses `vlc_len = TEX_VLC_BITS - len8`, which is the longest code under that 10-bit prefix. Only one prefix, `1111111000`, holds codes of different lengths. The 15-bit level-0 escape `111111100000000` shares it with the 16-bit signed escapes, so it consumes 16 bits, both when it is decoded and in the partial-code check. Native's encoder never writes this code, but it appears in damaged DV.
- `dv_decode_ac`: when the reader's end cuts a code, the remaining bits are kept as partial bits and put in front of the reader the block continues in. They are always a proper prefix of a code, so later codes never start inside them. Levels are dequantised with unsigned 32-bit arithmetic, `(level * factor + 8192) >> 14`, and stored as int16. Arithmetic and logical shifts give the same low 16 bits.
- Each video segment (five macroblocks) is decoded in three passes:
  1. Each block reads its own area. Once a block is finished, its leftover bits are copied to the macroblock buffer.
  2. Unfinished blocks continue from the macroblock buffer, stopping at the first one that is still unfinished. When every block has finished, the rest of the buffer goes to the segment buffer.
  3. The unfinished blocks of all macroblocks continue from the segment buffer.

  With error concealment on (the default, `FF_EC_GUESS_MVS | FF_EC_DEBLOCK`), an STA nibble of `0xE`, STA nibbles that differ within the segment, or a block that overruns position 63 without an end-of-block code marks the segment buffer as damaged. The segment is then decoded once more without the segment pass. The damage flags stay set for the retry, exactly as in the C code.
- IDCT and placement:
  - Blocks with the DCT mode bit set use `ff_simple_idct248_put`: a field butterfly stored as int16, `idctRowCondDC_int16_8bit` on every row, and two 4-point column IDCTs. It is C code on every platform.
  - Other blocks use the idctdsp put IDCT: `ff_simple_idct_put_neon` with the PARTTRANS permutation for `-idct auto` on darwin-arm64, and the C simple IDCT for `-idct simple` or `-cpuflags 0`.
  - Macroblock shapes: 4:1:1 macroblocks are 32x8, except the rightmost column, which is 16x16 with its chroma block split into two 4x8 halves. 4:2:0 is 16x16. SD 4:2:2 is 16x8 and uses luma blocks 0 and 2. DV100 is 16x16 with field interleaving when block 0's mode bit is set, and 32x8 on the last 1080-line row.
  - The DV100 last-row field blocks go through `idsp.idct` in place and then `put_block_8x4`. This clips exactly like the put IDCT of the same algorithm, so the port uses the put IDCT on a temporary block.
  - Both DV100 720p half-frames use the `dv_calculate_mb_xy` displacement.
- Frame properties: the sample aspect ratio comes from the VAUX source control pack (16:9 when the aspect field is 2, or 7 with APT 0), and so do the interlace and field-order flags. Native decodes in slice and frame threads, but each video segment is independent, so threading does not change the pictures.

Not ported: `lowres`. The encoder is in [DV video encoder and the raw DV muxer](dv-encoder-muxer.md).

## Demuxer and the CLI path

- Probing: `-f dv`, or one undeclared input whose first 2048 bytes score 75 in `dv_probe`. That is the first window of `av_probe_input_buffer2`, and a frame start always scores 75 there. An undeclared `.dv`/`.dif` input that scores lower (for example, a file with a junk prefix) is refused explicitly, because the larger probe windows and the other probes are not ported. Other inputs fall through to the other routes.
- `dv_read_header`:
  - The DIF header is searched for byte by byte, including the subcode marker case that seeks back 163 bytes.
  - The profile comes from the first 480 bytes, with a buffer size of 480. A dsf-0 PAL file is therefore read as NTSC, as in Native.
  - Inputs without a header, or shorter than 480 bytes after it, fail like `avformat_open_input`: no output, exit 183.
- `dv_read_packet`:
  - Each frame is read into one reused buffer. A short last read leaves the previous frame's bytes behind it, and Native decodes that mixed frame; the port reproduces it.
  - Audio streams are created when they are first seen. Their packets are queued behind the video packet of the same frame, as `avpriv_dv_get_packet` returns them.
  - Video packets carry `pts` in 1/60000. Audio packets carry `pts` in 1/14112000, resynchronised to the video clock when the two drift apart by at least one packet's duration.
  - Audio supports 16-bit PCM and 12-bit nonlinear PCM (`dv_audio_12to16`). Both silence the error codes 0x8000 and 0x800. 48, 44.1 and 32 kHz are supported, as are two stereo pairs for DVCPRO50 and 12-bit 32 kHz, and the 720p half-frame pairs.
- Timing in the CLI:
  - The start time is 0, so there is no `ts_offset`.
  - The video clock is the profile rate (`av_guess_frame_rate`: the demuxer's `avg_frame_rate` is 60000/1, so `r_frame_rate` wins).
  - Frames take the stream sample aspect ratio (`sar_override`).
  - Sync is VFR for framecrc/framemd5. For rawvideo it is CFR, or VSCFR when the file has no audio.
  - Audio frames go through `audio_ts_process` into 1/sample_rate. The `pcm_s16le` decoder and encoder leave the bytes unchanged.
- Stream selection:
  - By default the output gets the video stream and the first audio stream. The framecrc/framemd5 muxers default to `pcm_s16le`, and all DV audio streams are stereo, so the first one is the best.
  - rawvideo gets no audio.
  - `-map` accepts `0`, `0:v`, `0:a`, `0:a:N` and `0:N`, with `?`. `-an` and `-vn` are also accepted.
- Frame limits (`-frames`, `-frames:v`/`-vframes`, `-frames:a`/`-aframes`) follow `fftools/sync_queue.c`. Streams with a limit are limiting. Every output stream keeps the frames that end no later than the earliest end of a limiting stream: after its limit, or at its last frame. So `-frames:v 3` also cuts the audio at the end of the third picture.
- The packets are interleaved like `ff_interleave_packet_per_dts`: smallest dts first, ties to the lower stream index.

The input is demuxed once before any output is opened. This pass covers the refusals, the timestamps and the decoder's own profile choice on each packet. A second pass decodes and writes.

Refused before any output:
- inputs:
  - profile changes between frames
  - aspect-ratio changes (Native keeps the probed stream aspect ratio)
  - audio streams that appear after the first frame
  - sample-rate changes
  - audio the demuxer logs errors for
- operations:
  - stream copy
  - filters, scaling, pixel format conversion, resampling
  - other encoders
  - input seeking, `-r`/`-framerate`
  - decoder option overrides
  - `-map` together with `-an`/`-vn`
  - frame limits below 1
  - outputs other than rawvideo, framecrc and framemd5
  - the linux-x64 profile unless `-cpuflags 0` (its SSE2 IDCT is not ported)

## Tests

- `tests/unit/dv.test.ts`:
  - the tables and every `dv_profiles` field against the pinned sources
  - the run/level lookup against a canonical bit-string assignment of the code lengths: prefix-free, complete, EOB `0110`
  - the consumed lengths against the longest code under each 10-bit prefix: only the level-0 escape differs (15 bits, consumes 16)
  - `ff_dv_frame_profile`'s special cases
  - an exact single cover of every picture by the work chunks' macroblocks, for every profile (and both 720p halves)
  - the 2-4-8 IDCT against a plain restatement over random blocks
  - synthetic DC-only frames of every profile in both DCT modes with both IDCTs, where every sample must equal the closed-form DC pixel
  - the aspect and field flags from the VAUX source control pack
  - random AC codes spilled across blocks, macroblocks and the video segment with the format's bit placement, compared with the C IDCT of the generated coefficients
  - STA concealment
  - `dv_probe` scores
  - `dv_audio_12to16` against the symmetric IEC 61834 expansion
  - 16-bit and 12-bit PCM placed with `dvenc.c`'s shuffle and recovered (including the 0x8000 silencing)
  - the header search after junk, the packet order, the audio resynchronisation against a naive restatement, and the reused buffer behind a short read
  - the route's framemd5 layout and its refusals (including exit 183 for `-f dv` without a header)
- `tests/differential/dv.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg on files written by Native's `dvvideo` encoder and `dv` muxer:
  - NTSC and PAL DV25 with 48 kHz audio to framemd5, framecrc, `-f rawvideo`, `.yuv`, `-an`, `-vn`, and `-f dv -bitexact`; four moving, noise and bar sources
  - DVCPRO25 4:1:1 PAL, DVCPRO50 NTSC and PAL (two audio streams, `-map 0`, `-map 0:a:1 -map 0:v`, `-map 0:2`), DVCPRO50 without audio, 1080i60, 1080i50, 720p60 and 720p50
  - 2-4-8 DCT blocks (`-flags +ildct`) in every SD format and DV100 field macroblocks, plus the last-row field macroblocks of 1080i50 and 1080i60, set by rewriting block 0's mode bit
  - `-idct simple`/`simpleneon`, `-cpuflags 0`, decoder threads
  - 44.1 and 32 kHz PAL audio; NTSC 44.1/32 kHz and 12-bit 32 kHz (two stereo pairs) set in the AAUX source pack; frames without an AAUX source pack (resynchronisation); 16:9 aspect flags
  - truncated last frames (the reused buffer), a junk prefix under `-f dv`, concealed segments (STA nibbles), a single frame
  - corrupted video payloads: a single changed byte that puts the level-0 escape in a chroma block (framemd5, `-idct simple` rawvideo, `-cpuflags 0`), and 1800 seeded random bytes in video DIF blocks across a file
  - `-frames:v`, `-frames:a`, `-frames`, `-vframes`, and `-aframes -vn` across both streams; explicit `-c:v rawvideo -c:a pcm_s16le -pix_fmt`
  - refusals: filters, pixel format conversion, `-ss`, stream copy, the linux-x64 profile, `-flags`, a frame of another system mid-file; the 183 status of a header-less `-f dv` input
  - the Node CLI launcher
