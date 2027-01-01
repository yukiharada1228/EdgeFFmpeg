# aresample

`aresample` is the explicit swresample filter (libavfilter/af_aresample.c) on the linear audio chain (`-af` and `compileAudioFilterChain`). It runs on a literal port of the default swr engine, `SwrContext` in `packages/swresample/src/swr.ts`. The older independent FIR (`resampleAudio`, the automatic CLI `-ar` path) is unchanged. Its output is numerically close to Native but not byte-identical, so it is not used here.

## Options

Native syntax: the positional `sample_rate`, then the swr child options as `key=value`. A later key wins, and aliases share one value. When `sample_rate` is positive it takes priority over `osr`, as in query_formats.

| Option | Accepted |
|---|---|
| `sample_rate`, `osr`/`out_sample_rate` | decimal integers 0..INT_MAX (0: keep the negotiated rate) |
| `osf`/`out_sample_fmt` | sample format names or their AVSampleFormat index, -1 for none; s64/s64p refused |
| `ochl`/`out_chlayout` | `mono`, `stereo` |
| `filter_size` | 0..INT_MAX. With a phase count of 1, filter_size 0 and 1 give the one-tap nearest-sample resampler, which is refused |
| `phase_shift` | 0..24 |
| `linear_interp`, `exact_rational` | set_string_bool names or 0/1 |
| `cutoff`/`resample_cutoff` | decimal 0..1 (0: 0.97) |
| `tsf`/`internal_sample_fmt` | s16p, fltp, dblp |
| `dither_method` | 0, `rectangular`, `triangular` |
| `resampler` | `swr` or 0 only. `soxr` is not in the reference build: it fails like Native ("Requested resampling engine is unavailable") |
| `matrix_encoding`, `filter_type` | `none`, `kaiser` only |

Refused before output:
- soxr-only options (`precision`, `cheby`)
- timestamp compensation (`async`, `min_comp`, `min_hard_comp`, `comp_duration`, `max_soft_comp`, `first_pts`)
- input-side overrides (`isr`, `isf`, `ichl`, `uchl`)
- mix levels and rematrix volume/maxval
- swr `flags`, `dither_scale`, `output_sample_bits`, `kaiser_beta`
- generic filter options, `enable`, expressions, quoting

## Negotiation

aresample declares the new `converter` descriptor flag. Its input link takes every format, rate and channel count. Its `formats()` list (osf, or every format) describes only its output link. Native merges that link with later lists and the encoder:
- When the input link carries one format and the merged list holds it, reduce_formats keeps that format.
- Otherwise the format comes from swap_sample_fmts and pick_format.

The segment model in `chain.ts` starts a new segment at each converter, and a whole-chain negotiation takes converter picks from it. aresample rounds its own float-to-integer output with the profile it is given. `requiresScalarRounding` therefore skips converter steps, so `-cpuflags 0` is needed only when a later step or the encoder converts float to integer.

When the chain has no rate argument, the output rate stays the input rate. A later `-ar` or `-ac` is negotiated into aresample by Native. Here it is refused before output:
- `-ar` fails with "aresample with sample rate conversion is not implemented".
- `-ac` fails with "Channel conversion after aresample is not implemented".

Use `sample_rate`/`ochl` instead.

## Processing

`resampleAudio` in `aresample.ts` follows activate():
- Each input frame gives at most one frame from filter_frame. The output size is `n_in*ratio + 32` plus `min(delay, max(4096, n_out))` from `swr_get_delay`. The timestamp is `ROUNDED_DIV(swr_next_pts(av_rescale(pts, tb.num*out*in, tb.den)), in_rate)`.
- While a frame fills its whole buffer (more_data), and after the input ends, flush_frame emits frames of up to 4096 samples, stamped with `swr_next_pts(INT64_MIN)`.
- After the input ends, the flush reflects the last `(min(buffered, filter_length)+1)/2` samples.

The SwrContext port is literal: swr_init's internal format, resample_first and full_convert choices, invert_initial_buffer's mirrored start, and the in_buffer bookkeeping of resample(). Output counts and frame sizes therefore match Native on every partition. `count()` replays swr with a count-only context that builds no filter bank.

The arithmetic follows the darwin-arm64 reference objects:
- **build_filter.** The Kaiser window with libsystem_m `sin()` (darwin-libm.ts), one fused `1-w*w`, and Horner av_bessel_i0. Coefficients are `(y*scale)/norm`, stored as float or double, or lrintf-clipped int16. For even phase counts each row is mirrored in place.
- **Default profile (NEON).** resample_common for fltp and s16p uses the aarch64 kernels: four fmla lanes for taps j, j+4, …, reduced as `(l0+l1)+(l2+l3)`, then a C tail with fmadd. The float-to-s16 converters (flt→s16 and fltp→s16p with sqrshrn rounding, two-channel fltp→s16 with sri floor) cover the first `len & ~15` samples, and C lrintf covers the rest. fltp→s16 with more than two channels (the nch kernel) is refused.
- **`-cpuflags 0` and double.** The compiled C. clang vectorizes the first `pairs & ~3` tap pairs of the float kernel from 8 taps, and the first `pairs & ~7` pairs of the double kernel from 16 taps. That vectorized part uses separately rounded products added in order. Every other multiply-add is fused.
- **resample_linear.** It interpolates as `fma((double)(v2-val)*inv_src_incr, frac, val)`. It runs when the exact rational phase count exceeds `1<<phase_shift`, or with `exact_rational=0`.
- **Rematrix and dither.**
  - Automatic mono↔stereo matrices use √½ gains. These are normalized to 0.5 for integer output or internal formats.
  - Q15 error diffusion is used for s16p.
  - sum2/copy kernels are fused as on arm64.
  - Dither noise: `swri_get_dither`'s LCG per-channel seeds, over `2*max(n,65536)` samples per channel.

`fma64`/`fma32` give one-rounding multiply-adds without BigInt on the hot path.

## Paths and memory

aresample works on two CLI paths:
- The PCM CLI path (WAV, raw PCM, AIFF/AU inputs), through the retimed path. It declares `clock`/`retime`, so Native input frames run through the chain in a silent planning pass before output, and the actual frames are muxed.
- The FLAC decode path.

Both pass the `-cpuflags 0` profile as `cpuProfile`. Stateless steps may sit beside aresample, and so may stream steps that emit only their input's samples (asetnsamples, biquads, afade, areverse, aloop, pan, and others). Steps that generate a tail (aecho, apad, adelay, chorus) are refused.

The reservation declares five frames: the output frame and swr's postin/midbuf/preout/in_buffer. It also declares resident state: the filter bank (`filter_alloc*(phase_count+1)` coefficients) and the dither noise. Both must fit one buffer.
- At the default 64 KiB launcher buffer, 44.1→48 kHz (25.7 KB) and 44.1→8 kHz (59.6 KB) fit.
- 44100→44101 (1025 phases, 164 KB) and dither (1 MiB for stereo float) need a larger `--max-buffer-bytes`. Otherwise they fail with `resource-budget` before output.
- Output frames larger than one buffer are refused when they occur, which is during the planning pass.

## Evidence

All of these ran on darwin-arm64 against the pinned reference (sha256 1b86106f…ab92) at test time.

`tests/differential/aresample.test.ts`:
- 252 byte comparisons of framemd5 and WAV for s16/flt/dbl/s32/u8/mono/loud/48 kHz inputs, covering the three scoped forms, 14 further option forms, five encoders, dither, tsf and both CPU profiles.
- 166 comparisons on the other paths:
  - FLAC 16- and 24-bit input
  - raw PCM input
  - 20 chains with existing filters
  - short and empty inputs
  - input and output time options
  - s16le, md5, WAV and framecrc outputs
- 8 library-API runs on Native frame boundaries, compared row by row with framemd5.
- 28 refusal statuses, with no output file created, plus one comparison proving the 48 kHz bank fits the default 64 KiB launcher buffer.

`tests/differential/audio-format-negotiation.test.ts` now covers 445 chains: aresample and `aresample=osf=s16p` as neighbours of every stand-in, plus five converter chains. Of its 31,150 cases, 28,536 match Native in every non-transparent step, and 2,614 refuse explicitly.

`tests/unit/aresample.test.ts` restates:
- the polyphase resampler in plain double arithmetic (within 1e-12 for double, 2e-6 for float, on every partition)
- the FMAs against the exact BigInt FMA
- av_bessel_i0 against its power series
- av_reduce, geometry, internal format and dither scale
- the NEON and C conversions
- rematrix, negotiation, framing, cancellation and reservations

Not established: Linux x86-64 (the model is the arm64 reference), workerd, production Cloudflare, complex graphs (`-filter_complex`), and soxr.
