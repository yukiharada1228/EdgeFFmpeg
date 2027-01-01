# AAC-LC decoder

AAC-LC audio in MP4/MOV, Matroska and raw ADTS files is decoded in TypeScript on
the pinned FFmpeg 9.0.2 model of the float `aac` decoder, which produces `fltp`.
Native is not executed at runtime and there is no fallback. The scope is AAC-LC
(audio object type 2) with 1024-sample frames.

## Decoder (`@edge-ffmpeg/avcodec`, `src/aac/`)

`AacDecoder` ports `aacdec.c`, `aacdec_proc_template.c`, `aacdec_dsp_template.c`,
`aacdec_float.c` and `aacdec_tab.c` for the AAC-LC paths. `decode(packet)` returns one
frame (planar float samples in the output channel order, the sample rate and the
native channel mask) or `null`, exactly like `aac_decode_frame`.

- **Configuration.** The AudioSpecificConfig goes through `mpeg4audio.ts` with
  the sync extension, so `sbr`/`ps` carry Native's explicit or implicit state.
  Without extradata, the codec parameters select the default configuration
  (`ff_aac_sample_rate_idx`, `ff_mpeg4audio_channels`). The output configuration
  machinery is literal: `push/pop_output_configuration`, `sniff_channel_order`
  with its stable sort, `ff_aac_output_configure` (the unsorted copy in the
  configuration, the caller's map sorted in place) and the `ff_aac_get_che`
  remapping quirks (mono signalled with a CPE, stereo with an SCE, a
  misreported last channel). Channel configurations 1 to 7, 11 and 12 and PCE
  layouts are accepted. Configuration 7 gets the 7.1 layout Native assumes
  without `-strict`. The native encoder writes configuration 12 for 7.1.
- **Syntax.** SCE, CPE, LFE, DSE, PCE and FIL elements; `ics_info` with window
  grouping; section data; scalefactors with the intensity and noise offsets and
  their clipping; pulses; TNS data; M/S masks; gain control data (parsed and
  ignored, like Native). DRC and fill extension payloads are parsed and
  ignored. ADTS headers at the start of a packet are parsed by the decoder, as
  Native does for ADTS and MPEG-TS input.
- **Spectral data.** The Huffman codebooks are generated from `aactab.c`
  (`tools/differential-runner/aac/generate-tables.mjs`) with the
  `ff_aac_codebook_vector_idx` symbols. The dequantisation follows `VMUL2`,
  `VMUL4`, `VMUL2S` and `VMUL4S` (sign bits flip the scale's sign bit), and
  codebook 11 uses the `ff_cbrt_tab` bit patterns with the sign OR-ed in,
  followed by `vector_fmul_scalar`. PNS draws from the decoder's LCG
  (`random_state` starts at `0x1f2e3d4c` and runs across channels and frames),
  computes the energy with `ff_scalarproduct_float_neon` and scales by
  `sf / sqrtf(energy)`.
- **Tools.** M/S uses `butterflies_float`, intensity stereo uses
  `vector_fmul_scalar`, and TNS follows `compute_lpc_coefs` and the all-pole
  filter. In `aacdec_float.o` the LPC recursion is two FMADDs and the filter tap
  is an FMSUB, reproduced with a binary32 FMA.
- **Filterbank.** `InverseMdct` is av_tx `AV_TX_FLOAT_MDCT` inverse as
  `av_tx_init` selects it on darwin-arm64: `ff_tx_mdct_inv_float_c` over the
  preshuffled in-place `ff_tx_fft_sr_ns_float_neon` (512 points for the long
  window, 64 for the short one). The NEON split-radix FFT is the
  instruction-level model from the atempo RDFT. It moved to
  `packages/swresample/src/tx-float.ts` so that libavcodec and libavfilter share
  it. With an identity map it is the `ns` variant. Every `CMUL` of
  `tx_float.o` is `re = fma(a.re, b.re, -(a.im*b.im))`,
  `im = fma(a.re, b.im, a.im*b.re)`. The `exp` twiddles are
  `ff_tx_mdct_gen_exp` in double with the preshuffle map. Overlap-add uses
  `ff_vector_fmul_window_neon` (one rounded product, then one FMLA/FMLS) for
  every long, start, stop and eight-short transition of `imdct_and_windowing`.
- **Tables.** `ff_cbrt_tab`, `ff_aac_pow2sf_tab`, the KBD windows (with
  `av_bessel_i0` on both intervals) and the sine windows are computed the way
  the initialisers compute them. One exception: the reference libsystem_m
  `sinf` is not correctly rounded. At 17 sine window indices it returns the
  neighbour of the correctly rounded value. Those indices are listed in
  `windows.ts`, and the oracle comparison checks every value again.

The decoder refuses, with `AacError` code `unsupported`:

- SBR and PS. This covers explicit signalling in the AudioSpecificConfig
  (Native would decode HE-AAC at the extension rate). It also covers implicit
  SBR data in the first frame: an `EXT_SBR_DATA` payload while `sbr` is -1
  and the configuration is not yet locked, which Native would start
  upsampling. SBR data that Native ignores is skipped the same way: after the
  first frame, or with `sbr` 0 from a sync extension.
- AAC Main, LTP, SSR, ER, LD, ELD and USAC object types, and 960-sample frames.
- Coupling channel elements.
- PCE height extensions, 22.2 layouts and layouts without a native order.
- `libfaac` fill markers, which make Native skip 1024 decoded samples.
- Configured channel elements missing from a frame. Native outputs a stale
  buffer for them.
- Data after the END element, which Native decodes as a further frame.

Decoding failures (reserved `ms_present`, invalid band types, scalefactors out
of range, TNS order overflow, overreads, invalid Huffman codes) raise
`invalid-data`. Native logs these, drops the packet and continues. This port has
no error concealment, so the command fails.

## Inputs and outputs (`@edge-ffmpeg/avformat`)

`aac-decode.ts` accepts one input and one PCM output that decodes audio. That
means WAV, AIFF, AU, raw PCM formats, framecrc or framemd5, with no `-c copy`.

- **MP4/MOV.** A declared `mp4`, `mov` or `m4a` format, or an ftyp-first file.
  The track parameters come from the mov.c/isom.c port of the ADTS copy route
  (`adtsAudioStream`, PCE configurations included). The edit-list skip and
  discard side data come from the MP4 demuxer. A video track is ignored for
  formats that cannot carry video. For framecrc and framemd5 it must be
  deselected with `-vn` or left out by `-map`; otherwise the request stays with
  the other MP4 (or Matroska) routes. That decision is made from the tracks and
  `-vn`/`-map` before the AAC option whitelist runs, so video options such as
  `-c:v rawvideo`, `-pix_fmt` or `-fps_mode` still reach the H.264 routes
  (`tests/integration/aac-h264-routing.test.ts`).
  Several audio tracks need `-map`. WAV/AIFF/AU output of files whose `udta`
  holds tags needs `-map_metadata -1`.
- **Matroska.** An `A_AAC` track with a CodecPrivate AudioSpecificConfig.
  `CodecDelay` becomes `initial_padding` (`av_rescale_q` to 1/sample_rate), and
  `demux.c` injects it as `skip_samples` on the first packet. Global tags that
  the WAV/AIFF/AU writers would copy need `-map_metadata -1`, as for FLAC.
  `OutputSamplingFrequency` (SBR) is refused.
- **ADTS.** `-f aac`, or an undeclared input where `adts_aac_probe` finds three
  chained frames from the start (score 51). It produces one packet per ADTS
  frame with its header. ID3v2, ID3v1 and APE tags, data between frames,
  truncated tails and channel configuration 0 are refused.

Frames come from `decodeAacAudioFrames`, a `DecodedAudioSource`. It decodes the
first frame while preparing, which is what `avformat_find_stream_info` does, so
the sample rate, the layout and the implicit SBR refusal are settled before any
output. It then applies `discard_samples` from `libavcodec/decode.c`: the skip
side data first, then `AV_FRAME_FLAG_DISCARD` (which consumes the skip count),
then the remaining skip, then `discard_padding`. The shared decoded-audio passes
count and encode the samples. For 16-bit targets, each whole frame is converted
with the modelled swresample NEON routine. Above two channels this is now
`conv_fltp_to_s16_nch_neon`, which floors every channel like the stereo routine.

Supported options are `-c:a aac` on the input, `-map`, `-vn`, `-frames:a`,
`-map_metadata 0|-1`, `-bitexact`/`-fflags +bitexact`, `-y` and `-n`, plus any
PCM codec the output muxer accepts. The following are refused before any output
is opened:

- `-c:a aac_fixed`, `aac_latm` and other decoders.
- `-cpuflags`. Only the default NEON profile is modelled; the C codelets of
  `-cpuflags 0` are not.
- `-dual_mono_mode`.
- Input and output `-ss`, `-t` and `-to`.
- `-af`, `-ac` and `-ar`. Native converts to s16 after the filter graph, so the
  per-frame NEON conversion boundaries would differ.
- AIFF above two channels, where `ff_mov_write_chan` layout tags are not ported.
- AAC in MPEG-TS. The mpegts route reports the stream as unsupported for
  decoding.

## Evidence

`tests/differential/aac.test.ts` (7 tests) runs the pinned reference at test time:

| test | checks |
| --- | --- |
| tables | `ff_cbrt_tab`, `ff_aac_pow2sf_tab`, both KBD windows and both sine windows (10,924 values) from `tools/differential-runner/aac/oracle.c`, which links the pinned static libraries (`build-oracle.mjs aac`) |
| DSP kernels | 220 random cases through `av_tx` inverse MDCT 1024/128 and the library's `vector_fmul_window`, `scalarproduct_float`, `butterflies_float` and `vector_fmul_scalar` (the NEON versions) |
| decoder | 32 fixtures decoded to `f32le` through the CLI, byte for byte against Native, with the manifest's Native hash as a drift check |
| CLI | 439 complete commands: 32 fixtures × 14 variants (WAV with and without `-bitexact`, f32 WAV, s16le/s32le/s16be/u8/alaw raw, framecrc, framemd5, `-frames:a 3`, AIFF, AU, and an explicit `-c:a aac` with `-map`, `-vn` and `-map_metadata -1`), without AIFF for the 9 fixtures above two channels |
| declared formats | `-f mp4`, `mov`, `m4a`, `matroska` and `aac` (14 commands) |
| launcher | 4 Node launcher (`tools/cli/run.mjs`) commands over MP4, Matroska and ADTS |
| refusals | an SBR-signalled MP4, AAC in MPEG-TS and 5.1 AIFF are refused with no output file, while Native writes one |

The fixtures in `tests/fixtures/aac` are generated by `generate.mjs` from lavfi
signals with the native `aac` encoder:

- Mono and stereo at 8, 11.025, 12, 16, 22.05, 24, 32, 44.1, 48, 64 and 96 kHz.
- 3.0, 4.0, 5.0, 5.1 and 7.1 layouts.
- Click trains for short windows.
- PNS and intensity stereo at low bitrates.
- The twoloop and fast coders, with M/S/IS/PNS/TNS disabled in one case.
- PCE streams (`-aac_pce 1`).
- MP4, Matroska, ADTS and MPEG-TS containers, plus an MP4 with a video track.
- Two AudioSpecificConfig edits: channel configuration 7, and an explicit SBR
  sync extension.

`tests/unit/aac.test.ts` (10 tests) needs no native binaries:

- The codebooks are complete prefix codes.
- The tables are within one ulp of their definitions, and the windows satisfy
  Princen-Bradley.
- The NEON window, dot product, butterflies and scalar multiply match a
  restatement built on an independent exact FMA.
- The inverse MDCT matches a direct O(N²) sum.
- The NEON nch float to s16 conversion is checked.
- Crafted raw data blocks cover every accepted channel configuration's plane
  order and the mono-with-CPE remap.
- The implicit SBR refusal and the skipped SBR payload under `sbr` 0 are
  checked.
- Object-type, frame-length, SBR/PS, coupling and prediction refusals are
  checked.
- ADTS headers inside packets, the PNS LCG and `adts_aac_probe` are checked.
- CLI refusals leave no output file.

Pulse data is never written by the native encoder, so it is not compared with
Native; `cbrtf` is modelled with `Math.cbrt`. The Workers suite was not run for
this item.
