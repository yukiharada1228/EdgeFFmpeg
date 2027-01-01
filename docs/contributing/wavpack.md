# WavPack decoder, wv demuxer and wv muxer

This item ports the PCM paths of the WavPack decoder (`decoder.wavpack`, `codec.wavpack`), the raw WavPack demuxer (`demuxer.wv`) and the wv muxer for stream copy (`muxer.wv`) from the pinned FFmpeg 9.0.2 tree, plus WavPack stream copy into the existing matroska muxer. Decoded output and copies are byte-exact with the pinned arm64 Native reference for integer lossless and hybrid (lossy, no correction file) streams, mono, stereo, false stereo and multichannel (multi-block) frames, 8/16/24/32-bit integer and 32-bit float data.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/wavpack/decoder.ts` | `wavpack.c`: `wavpack_decode_frame` (block walk, channel offsets), `wavpack_decode_block` (every metadata sub-block with the literal `bytestream2` semantics, including the `continue` paths that do not skip a payload), `wv_get_value` (zero runs, the holding-one/zero unary code, medians, `get_tail`), `update_error_limit` (hybrid bitrate and balance), `wv_unpack_stereo`/`wv_unpack_mono` (every decorrelation term, the s16p 32-bit and wider 64-bit weight products, joint stereo, the s16p "too large" check) and `wv_get_value_integer`/`wv_get_value_float` (extra bits, INT32INFO shifts, hybrid clipping, FLOATINFO). |
| `packages/avcodec/src/wavpack/tables.ts` | `wavpackdata.c` tables, `wp_exp2`/`wp_log2` and `wv_rates` (`wavpack.h`). |
| `packages/containers/src/wv.ts` | `wvdec.c` (`wv_probe`, `wv_read_block_header` with the seek-back sub-block parse for channel info and custom rates, `wv_read_header`, `wv_read_packet`), `wv.c` (`ff_wv_parse_header`), `apetag.c` (`ff_ape_parse_tag`, `ff_ape_write_tag`), `wvenc.c`, and `mkv_reformat_wavpack`. |
| `packages/avformat/src/wavpack-decode.ts` | Option planning and refusals, whole-stream validation and a two-pass decode before any output, the `audioconvert.c` conversions into the PCM encoders, raw/WAV/framemd5 muxing, wv copy and Matroska copy. Routed from `packages/avformat/src/index.ts` (`-f wv`, or an undeclared input `wv_probe` claims). |

## Decoder behaviour ported

- Output formats as Native selects them: `s16p` for 8- and 16-bit blocks (8-bit data is shifted into the high byte by `post_shift`), `s32p` for 24- and 32-bit blocks, `fltp` for float blocks. The decoder never outputs `u8p`; `bits_per_raw_sample` is `((flags & 3) + 1) * 8`.
- The bit reader is the safe little-endian `get_bits.h` reader over the packet: reads past a `WP_ID_DATA` or `WP_ID_EXTRABITS` sub-block come from the packet bytes that follow it (later sub-blocks, the next block header) and then from the 64 zero padding bytes, and the index stops 8 bits past the end, so `get_bits_left` and the "Too few bits" path match Native exactly. The unchecked `bytestream2_get_le16u` of long sub-block sizes reads past the block the same way.
- All integer arithmetic reproduces the C types: `unsigned` wraps in `INC_MED`/`DEC_MED`, `base`/`add`/`mid`, `get_tail`, the s16p `(int)(weight * (unsigned)sample + 512) >> 10` product and the exact 64-bit product of the wider formats, `int16_t` truncation of `wp_exp2` arguments, and the `int` narrowing of the output shift.
- Float samples are produced as bit patterns (`(sign << 31) | (exp << 23) | mantissa`) and stay bit patterns through every output, so NaN payloads survive; the extra-bits "padding" early return gives +0.
- CRCs are not checked, as `err_recognition` defaults to 0 in Native (corrupt data decodes exactly as Native decodes it). Per-block-index frame contexts persist across packets (terms and float parameters), as the `fdec` array does.
- Errors: a packet whose block fails returns the Native message (for example "Block size ... is out of bounds", "No block with entropy info", "sample L R too large", "Mismatching number of samples in a sequence") and is dropped, and decoding continues, as Native does.

## Demuxer and muxers

- Detection: `wv_probe` (score 100) on the first 2048 bytes of an undeclared input, whatever its name, or `-f wv`.
- Header: zero-sample blocks before the first audio block are skipped; a multi-block first frame or a custom rate (index 15) triggers the seek-back parse of `ID_CHANNEL_INFO` (all six size forms) and `ID_SAMPLE_RATE`; the stream layout is `av_channel_layout_from_mask` of the mask. The APE tag is parsed from the end of the file (text items, with `av_dict_set`'s case-insensitive, swap-with-last replacement and C-string values); packets stop at the tag start.
- Packets: one packet per frame (the blocks up to `WV_FLAG_FINAL_BLOCK`), pts = `block_idx` and duration = `samples` of the last block read. Demuxer errors (an invalid block header, a version outside 0x402..0x410, changed bits per sample/channels/rate, a short first block body) end the input as Native's "Error during demuxing" does; a short header or later block ends it as EOF.
- `-c:a copy` into `-f wv`/`.wv`: packets written unchanged, the summed first-block sample counts patched into byte 12 of the first block (the seekable `wv_write_trailer`), then `ff_ape_write_tag` of the output metadata (the input's APE items by `copy_meta`, `-metadata`, `-map_metadata -1`, and `encoder` = `Lavf63.1.102` unless `-bitexact`).
- `-c:a copy` into Matroska (`-f matroska`/`.mkv`, with `-bitexact` as every Matroska route requires): `A_WAVPACK4`, the demuxer's 2-byte version extradata as CodecPrivate (`put_wv_codecpriv`), Channels and BitDepth from the parameters `avformat_find_stream_info` takes from the first decoded frame, blocks reduced by `mkv_reformat_wavpack`, global tags from the APE items.

## Outputs

`u8`, `s16le`, `s24le`, `s32le`, `f32le`, `wav` (`pcm_s16le` by default, or `pcm_u8`, `pcm_s24le`, `pcm_s32le`, `pcm_f32le`) and `framemd5` (any of those codecs; rows carry the packet timestamps). The decoder output goes through the conversion Native's auto-inserted `aresample` performs directly (`swri_audio_convert` without resampling): integer shifts (`s32 >> 16`, `s16 << 16`, `>> 24 + 0x80`), `float` scaling of integers, `llrintf` with `av_clipl_int32` for float to s32 (the pcm_s24le encoder takes s32 and keeps the top 24 bits), `lrintf` with the `long` to `int` narrowing before `av_clip_uint8` for float to u8, and the default arm64 NEON fltp to s16 path (`packages/swresample/src/neon-convert.ts`). Raw and WAV outputs write the frames back to back; the pcm_f32le WAV fact count is `maxpts - minpts + last_duration` from the packet timestamps.

## Refused before any output

DSD streams (`WV_DSD_DATA` flags or an `ID_DSD_BLOCK` sub-block), correction data (`ID_WVC_BITSTREAM`, `.wvc` files), ID3v1 tags and binary APE items (cover art, which Native turns into attachment streams), streams whose first block has no channel mask, channel counts without a native layout and no mask (unspecified order), layout/rate/format changes mid-stream, the wavpack encoder (a `.wv` output without `-c:a copy`, `-c:a wavpack`), stream copy into other muxers (Matroska audio `.mka`, WebM, WAV, ...), Matroska without `-bitexact`, `-ac`/`-ar`/`-sample_fmt`, filters, seeking and other options, global options other than `-y`/`-n`/`-hide_banner`, `creation_time` metadata, APE metadata other than `encoder` into WAV (RIFF INFO), and a decode error rate above `-max_error_rate` (2/3): Native writes its output and exits with status 69; the port refuses.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`), whose `wavpack` encoder writes the lossless fixtures:

- `tests/differential/wavpack.test.ts` (complete-file comparisons)
  - 32 Native-encoded streams: compression levels 0/1/3/default/8, joint stereo forced off and on, mono, false stereo (`-optimize_mono`), u8 stereo and mono, 24-bit stereo at 96 kHz and mono at level 8, full-range 32-bit (INT32INFO extra bits), shifted 32-bit, float (normal, above 1.0, inf/NaN/denormal/-0, 1e10/-3e9), 3.0 float, quad, 5.1, 7.1 24-bit, 5.0(side), 6.1, 8 and 192 kHz, the custom rates 7350 and 37800 Hz, silence, a 441-sample stream and 22050-sample blocks, each as s16 WAV, f32 WAV, raw s32, framemd5, wv copy and Matroska copy (192 comparisons).
  - Every PCM output for eight of them: u8/s16le/s24le/s32le/f32le raw, pcm_u8/pcm_s24le/pcm_s32le WAV and pcm_s32le/pcm_f32le framemd5 (80 comparisons).
  - 21 synthesized streams (`tests/helpers/wavpack-synth.ts`) for syntax the Native encoder never writes, with the same six outputs: hybrid 8/16/24/32-bit and float, hybrid bitrate and balance, hybrid mono, false stereo and a 5.0 multi-block frame, the hybrid 32-bit 24-bit clipping rule of INT32INFO, float extra bits with every FLOATINFO flag, INT32INFO extra bits and duplicate shifts, the header shift field, odd/long/unknown/ignorable sub-blocks with a custom rate, zero-sample blocks, dense payloads and version 0x402 (126 comparisons; some synthesized packets fail decoding exactly as in Native).
  - Truncated, padded and corrupted inputs, a mid-stream version error and a stream without its first block (WAV, framemd5 and copy); APE tag copies with `-metadata`, `-map_metadata -1`, `-bitexact` and into Matroska; probe-based detection of extension-less and misnamed inputs; the CLI launcher; and the refusals above, each checked to leave no output file.
- `tests/unit/wavpack.test.ts`: `wp_exp2`/`wp_log2` against a naive restatement over the whole int16 range, header/probe bounds, the decorrelation passes (terms 1-8, 17, 18 and the cross-channel terms -1/-2/-3 with joint stereo) against a naive restatement on zero-residual runs, decoder error reporting, the conversions against naive formulas, the APE tag writer layout and reader semantics, `muxWv` and `mkv_reformat_wavpack`, and command planning.

## Not covered

DSD decoding (`dsd.c`), correction files, seeking/`AVFMT_GENERIC_INDEX`, the wavpack encoder, ffprobe output for wv inputs, and WavPack inside Matroska or other containers as input.
