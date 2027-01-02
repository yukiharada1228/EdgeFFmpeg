# DV video encoder and the raw DV muxer

This ports the pinned FFmpeg 9.0.2 `dvvideo` encoder and the raw `dv` muxer (commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for the SD 4:2:0 and 4:2:2 profiles:

- DV25 625/50 4:2:0 (PAL, 720x576 yuv420p, 25 fps)
- DVCPRO50 525/60 4:2:2 (720x480 yuv422p, 30000/1001 fps)
- DVCPRO50 625/50 4:2:2 (720x576 yuv422p, 25 fps)

The muxer interleaves `pcm_s16le` stereo audio at 48, 44.1 or 32 kHz (48 kHz only for 525/60). The decoder side is described in [DV decoder and demuxer](dv.md), and it reuses the same tables and profiles.

- `libavcodec/dvenc.c`:
  - `dvvideo_encode_init`: the profile choice and its failure message, and the fdct, fdct248 and ildct_cmp selection
  - `dv_guess_dct_mode`, `dv_weight_88` and `dv_weight_248`
  - `dv_set_class_number_sd`, `dv_init_enc_block`, `dv_guess_qnos`, `dv_encode_ac` and `dv_encode_video_segment`
  - `dv_write_pack`, `dv_write_dif_id`, `dv_write_ssyb_id`, `dv_format_frame` and `dvvideo_encode_frame`
- `libavcodec/dv_tablegen.h`: `dv_vlc_map_tableinit` (the reference is built without `CONFIG_SMALL`, so the map is 64 x 512)
- `libavcodec/dv_profile.c`: `av_dv_codec_profile2`
- `libavcodec/jfdctint_template.c`: `ff_fdct248_islow_8`
- `libavcodec/me_cmp.c`: `vsad_intra8` (the NEON version gives the same sums)
- `libavcodec/pixblockdsp.c`: `get_pixels`
- `libavformat/dvenc.c`:
  - `dv_init_mux` and `dv_write_header` (the default timecode)
  - `dv_audio_frame_size` and `dv_aaux_packs_dist`
  - `dv_write_pack`, `dv_inject_audio` and `dv_inject_metadata`
  - `dv_assemble_frame`
- `libavutil/timecode.c`: `av_timecode_get_smpte_from_framenum` and `av_timecode_get_smpte`

Notices: `packages/avcodec/NOTICE-DV`, `packages/containers/NOTICE-DV`, `packages/avformat/NOTICE-DV`.

Capabilities, both `partial`: `encoder.dvvideo` and `muxer.dv`. The notes of `codec.dvvideo` cover the encoder as well.

## Code

| File | Role |
|---|---|
| `packages/avcodec/src/dv/encoder.ts` | `DvVideoEncoder` (`encode(frame)` returns one packet of the profile's frame size), `dvCodecProfile`, `dvVlcMap`, `fdct248Islow8`, `vsadIntra8`, and the weight tables. |
| `packages/containers/src/dv/mux.ts` | `DvMuxer`: the `dv_init_mux` checks in the constructor, then `write(stream, data)` returns each DV frame once it is complete. Also exports `dvAudioFrameSize` and `dvSmpteTimecode`. |
| `packages/avformat/src/dv-output.ts` | `wantsDvEncode` and `executeDvEncode`: option parsing, the profile, the packet timeline, a simulated muxer run, then the real encode into dv, framemd5, framecrc or rawvideo. |
| `packages/avformat/src/index.ts` | Routes the encode just after the HuffYUV route. |
| `packages/cli/src/index.ts` | Declares `-quant_deadzone` and `-ildctcmp` as value options. |

## Encoder

- Profile choice: `av_dv_codec_profile2(width, height, pix_fmt, time_base)` returns the first profile of the size and format whose time base divided by the encoder's is a unit fraction. Otherwise it returns the first profile of that size and format. If nothing matches, the encoder fails with "Found no DV profile for WxH fmt video", and Native exits 234 before writing anything. For yuv420p and yuv422p input the port exits 234 with the same message and opens no output. Input in any other pixel format (yuv444p, rgb24, ...) first passes through the scale filter ffmpeg inserts to the encoder's best format, so Native picks the profile for the converted frames (720x576 yuv444p encodes as yuv420p PAL). That conversion is not ported, so the port refuses such input before opening anything, whether Native then succeeds or fails. When only the fallback matches (for example 720x576 yuv420p at 30 fps), Native encodes the PAL profile at the wrong rate. The port refuses that.
- DCT mode: without `-flags +ildct`, every block uses the 8x8 DCT. With `+ildct`, `dv_guess_dct_mode` compares `vsad_intra8` over the 8 rows (minus 400) with the sum of the two fields' 4-row `vsad_intra8`, and uses the 2-4-8 DCT (`ff_fdct248_islow_8`) when the frame difference is larger. The mode is guessed for every block that holds pixels, chroma included. ildct_cmp is read only under `+ildct`, and only its default (`vsad`, `FF_CMP_VSAD`) is implemented. `-ildctcmp` is still parsed (the cmp_func unit) when it is set without `+ildct`, because Native applies it with the encoder options: an unparsable value exits 234 either way.
- Forward DCT: `fdct[0]` is `ff_fdct_neon` for `-dct auto`/`neon` on darwin-arm64. It is `ff_jpeg_fdct_islow_8` for `-dct int`/`mmx`/`altivec` and for `-cpuflags 0`. Both are shared with the MJPEG encoder. `fdct[1]` is always `ff_fdct248_islow_8`, because no arch init overrides it.
- `dv_set_class_number_sd`:
  - A coefficient counts when `level + quant_deadzone > 2 * quant_deadzone` in unsigned arithmetic, which means |level| > quant_deadzone.
  - It is weighted by `(|level| * weight + 2^21) >> 22`. The products fit in 32 bits: the largest 2-4-8 coefficient, 8160, times 262144 is just under 2^31.
  - The class is 0 for no AC, 2 up to 255, and 3 above 255, plus 1 for chroma. In class 3 every level is halved and the area bit counts are rebuilt.
- `dv_guess_qnos` runs when the segment's AC bits exceed `(100*4 + 68*2) * 5`:
  - It lowers every macroblock's qno from 15, one step at a time and in macroblock order. On each step it requantises the areas whose `ff_dv_quant_shifts` entry changed, halving each level and updating the run lengths, including the size change of the next nonzero coefficient when it sits in a later area.
  - It stops as soon as the whole segment fits.
  - If qno 0 still does not fit, coefficients below 2, 4, 8, ... are pruned until the segment fits.
- `dv_encode_ac`:
  - Each block starts in its own area: a 9-bit DC `((dc >> 3) - 1024 + 2) >> 2`, the mode bit, the 2-bit class, then the run/level codes of `dv_vlc_map` with the sign bit, and the 4-bit EOB `0110`.
  - Codes that do not fit are split across the block's area boundary. The remainder is carried first into the other blocks of the macroblock, then into the whole segment, exactly as the three passes of the C code do.
  - Areas are zero-padded to the byte and filled with `0xff`.
- The frame: `dv_format_frame` writes the header, subcode and VAUX DIF blocks and the DIF IDs of the 9 audio and 135 video blocks of every sequence. The encoder leaves audio blocks at `0xff`. The VAUX source pack carries dsf and stype. The control pack carries the 4:3 aspect (the rawvideo input has no sample aspect ratio), frame, frame-change and interlaced flags, and `fs` = 0x40, because rawvideo frames are not top field first. APT is 0 for 4:2:0 and 1 otherwise.
- Native encodes with slice and frame threads, but each video segment is independent, so threading does not change the packets.

## Muxer

- `dv_init_mux`, with Native's messages and exit status 183 (`Could not write header`), before any output:
  - one dvvideo stream and at most two pcm_s16le stereo streams
  - 48/44.1/32 kHz, and 48 kHz only for 525/60
  - a second stereo pair only for the 50 Mbps profiles
- `dv_assemble_frame`:
  - The video packet is copied into the frame. Audio goes into per-stream FIFOs.
  - When the video and every stream's `4 * dv_audio_frame_size` bytes are present, the frame is completed:
    - the subcode timecode packs (`av_timecode_init` at the profile's `ltc_divisor`, frame 0, no flags)
    - the VAUX and subcode recording date and time, from the zero start time of a file without `creation_time`, so 1970-01-01 plus the frame's whole seconds
    - the AAUX packs of `dv_aaux_packs_dist`
    - the shuffled samples, swapped to big-endian
    - the FIFOs are then drained
  - NTSC 48 kHz uses the 1600/1602 pattern. PAL 48/44.1/32 kHz uses 1920/1764/1280 samples per frame.
  - Video frames that never get enough audio are dropped at the end, as in `dv_deinit`.
- Packet order: the s16le demuxer reads `ff_pcm_default_packet_size` packets (4096 samples at 48 and 44.1 kHz stereo, 2048 at 32 kHz). The decoder and encoder pass them unchanged, with dts in samples. Video packets have dts equal to the frame index in 1/fps. The route orders them like `ff_interleave_packet_per_dts` on complete streams: smallest dts first, ties to video (the lower stream index).
- The whole muxer run is simulated with empty payloads before the output is opened. If the audio runs out before the video, or too much audio is queued, Native's muxer fails in the middle of the file ("Can't process DV frame #N. Insufficient audio/video data or severe sync problem.") after writing part of it. The port refuses those commands up front instead.

## CLI

- Inputs:
  - input 0: `-f rawvideo` with `-video_size`, `-pixel_format` and `-framerate`
  - an optional input 1: `-f s16le` with `-ar` and `-ac` (the demuxer defaults are 44100 Hz mono)
- Outputs:
  - `-f dv` or a `.dv` name, whose default video and audio codecs are dvvideo and pcm_s16le
  - `-c:v dvvideo` with `-f framemd5`/`framecrc`, video only or with the audio stream
  - `-c:v dvvideo -f rawvideo`, the raw packets (video only)
- Options:
  - `-c:a pcm_s16le`, `-an`
  - `-flags +ildct`/`+bitexact`, `-ildctcmp vsad`, `-dct`, `-quant_deadzone` (AV_OPT_TYPE_INT, 0..1024)
  - `-threads`, `-thread_type`
  - `-bitexact`, `-fflags +bitexact`
  - `-pix_fmt` equal to the input format
  - `-frames:v`/`-vframes` without audio
  - the global `-cpuflags 0`

Refused before any output:

- profiles:
  - the 4:1:1 profiles (yuv411p: NTSC DV25 and DVCPRO25 PAL), because the planar 8-bit subsampled formats item has not landed
  - DVCPRO HD 1080i/720p
  - frame rates that only reach a profile through the `av_dv_codec_profile2` fallback
- inputs:
  - inputs other than declared rawvideo and s16le, including lavfi sources
  - partial trailing frames or sample frames
  - rawvideo frame rates that Native's stream probing retimes
  - more than one audio input
- options:
  - pixel format conversion, including input in a format other than yuv420p/yuv422p (which Native converts to the encoder's best format before choosing the profile), filters, `-aspect`, `-r`, `-s`, `-t`, `-ss`, `-map`, `-strict`
  - `-metadata` (creation_time) and `-timecode`
  - `-flags` other than `ildct`/`bitexact`, `-ildctcmp` other than vsad under `+ildct`
  - `-dct fastint`/`faan`
- outputs and pipelines:
  - framemd5/framecrc with more than two s16le channels
  - frame limits together with audio, because the sync queue cuts the audio at whole packets and leaves frames without audio, which makes Native fail mid-file
  - audio into the rawvideo muxer
  - other muxers
  - stream copy
  - the linux-x64 profile without `-cpuflags 0` or `-dct int`, because its SSE2 forward DCT is not ported
- the mid-file muxer failures described above

The differential refusal and failure cases also check that the port leaves no file, temporary files included, in its output directory.

## Tests

- `tests/unit/dv-encoder.test.ts`:
  - the weight tables and `dv_aaux_packs_dist` against the pinned sources
  - `dv_vlc_map` against a canonical code assignment of the dvdata.c lengths: sign bits, run prefixes, mirrored negative levels and the empty level-256 column
  - `ff_fdct248_islow_8` against a floating-point 2-4-8 transform (within 3), with exact DC for flat blocks
  - `vsad_intra8` against a plain sum
  - `av_dv_codec_profile2` and its fallback
  - the encoder's refusals
  - the DIF structure and VAUX packs of a packet
  - round trips through the dvvideo decoder for every profile, both forward DCTs and `+ildct`, with PSNR bounds and exact DC-only frames
  - pure noise forced down to qno 0
  - the monotone effect of quant_deadzone
  - the SMPTE timecode
  - the `dv_init_mux` messages
  - PCM injected by the muxer and recovered byte-exactly by the demuxer's `dv_extract_audio` at 48/32 kHz PAL and 48 kHz NTSC, with the timecode and the 1970-01-01 recording date
  - the sync failure and frame size error
  - `ff_pcm_default_packet_size`
  - the route's outputs, its refusals (no output opened) and the simulated mid-file failure
- `tests/differential/dv-encoder.test.ts`, byte-exact against the pinned darwin-arm64 Native ffmpeg:
  - PAL 4:2:0 to dv (`-f dv`, `.dv`, `-bitexact`), framemd5, framecrc and rawvideo, with frame limits. Seven more sources (mandelbrot, cellauto, smptebars, noise, alternating lines, black, white).
  - DVCPRO50 NTSC and PAL, with noise and line sources
  - `-flags +ildct` (field-detail sources in both formats, `-dct int`), quant_deadzone 0/1/20/1024/default/max, every `-dct` spelling, `-cpuflags 0`, threads, `-ildctcmp`
  - audio at 48/44.1/32 kHz in PAL, 48 kHz NTSC (the 1600/1602 pattern), DVCPRO50 PAL, longer audio than video (frames dropped at the end), slightly shorter audio, noise audio, framemd5/framecrc with audio (stereo and mono), `-an`
  - Native's failures with their statuses: no profile for yuv420p/yuv422p input (234), an unparsable `-ildctcmp` without `+ildct` (234), mono/default s16le, 44.1 kHz NTSC, 22.05 kHz (183)
  - refusals: 4:1:1, DVCPRO HD, a fallback rate, `-dct faan`/`fastint`, `-ildctcmp vsse`, pixel format conversion (`-pix_fmt`, and yuv444p/rgb24/gray input, including yuv444p at a size Native then fails on), framemd5 with three s16le channels, `-aspect`, `-vf`, avi, pcm_s24le, lavfi input, linux-x64. Also the two mid-file muxer failures (short audio, `-frames:v` with audio), where Native exits 234 after writing part of the file.
  - Edge-encoded DV identical to Native's and decoded identically
  - the Node CLI launcher
