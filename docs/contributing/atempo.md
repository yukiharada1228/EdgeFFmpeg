# atempo

`atempo` changes audio tempo without changing pitch (Native `libavfilter/af_atempo.c`, a WSOLA implementation), as in
`-af atempo=1.25` or `-af atempo=2,atempo=2`. The descriptor and the `yae_*` engine are in
`packages/avfilter/src/audio/atempo.ts`. The float RDFT it calls through `av_tx` is in
`packages/avfilter/src/audio/atempo-rdft.ts`. Provenance is recorded in `packages/avfilter/NOTICE-ATEMPO`.

## Options

`atempo` has one AVOption, `tempo` (AV_OPT_TYPE_DOUBLE, default 1, range [0.5, 100]). It is also the shorthand
option. Values are evaluated like `set_string_number`: `av_expr_parse_and_eval` with the `default`, `max`, `min`,
`none` and `all` constants, then the range check.

| Case | Native status | Candidate message |
|---|---|---|
| `atempo=0.4`, `atempo=101` | 222 | `Value 0.400000 for parameter 'tempo' out of range [0.5 - 100]; Error applying option 'tempo' to filter 'atempo': Result too large` |
| `atempo=abc`, `atempo=nan`, `atempo=tempo=` | 234 | `Error applying option 'tempo' to filter 'atempo': Invalid argument` |
| `atempo=foo=1` | 8 | `Error applying option 'foo' to filter 'atempo': Option not found` |
| `atempo=1:2` | 234 | `No option name near '2'` |
| `atempo=enable=1` | fails | `Timeline ('enable' option) not supported with filter 'atempo'` |

`atempo` and `atempo=` keep the default. The candidate refuses, before any output, forms that Native accepts but that
are not implemented here:

- expressions that call a function, because the evaluator's libm is not the reference's and the tempo reaches every
  fragment position;
- the generic `threads`, `thread_type` and `extra_hw_frames` options;
- quoting.

The runtime `tempo` command (`process_command`, then `yae_update`) is not implemented. The PCM CLI path has no
command source for audio filters.

## Engine

`ATempo` ports `ATempoContext` as written:

- `yae_reset`: the window is `sample_rate / 24` raised to a power of two. There is a ring of three windows, two
  fragments, and a Hann window computed in double with libm `cos` and then stored as float.
- The state machine of `yae_apply`: load a fragment, down-mix it, transform it, align it, reload it, then overlap-add.
- `yae_flush`, with the same asserts. An assert fails with `atempo failed as in Native: av_assert0 in ...`, where
  Native aborts.

Positions are int64 in C. Here they are doubles holding whole sample counts.

The arithmetic follows the object code of `af_atempo.o` (Apple clang, `-ffp-contract=on`):

- **Down-mix.** `(float)` conversions round to nearest. `FFMIN` is `fminnm`, and the strict `s < si` keeps the first
  channel on ties. u8 samples are taken unsigned, as in the C.
- **Cross-correlation.** `yae_xcorr_via_rdft`, in both its vectorised and its scalar loop, computes
  `re = fma(b.re, a.re, a.im*b.im)` and `im = fma(b.re, a.im, -(a.re*b.im))`, with the inner products rounded.
- **Alignment.** `drift` is `fcvtzs` of the double difference. The metric is
  `xcorr * (((float)(drift+i) * (float)(i-i0)) * (float)(i1-i))`, in three float multiplications. The comparison is
  strict and starts at `-FLT_MAX`.
- **Blend.** `out = fma(t0, w0, t1*w1)`, with `t1*w1` rounded. The integer stores are `fcvtzs` to 32 bits
  (truncating and saturating, NaN to 0), followed by `strb`/`strh`, so u8 and s16 keep the low bits of the saturated
  value. dbl samples are narrowed to float first, as `(float)*aaa` does.

`filter_frame`, `push_samples` and `request_frame` run on the `1/sample_rate` link:

- Each input frame of `n_in` samples asks for output frames of `n_out = (int)(0.5 + n_in / tempo)` samples.
- A partly filled output frame carries over to the next input frame. The EOF flush fills it first, then continues in
  frames of `ring = 3 * window` samples.
- The output pts is the first input pts plus the samples already output.
- An output frame of zero samples is Native's `ff_get_audio_buffer` failure (ENOMEM). The candidate fails the same
  way, before output, in the planning pass.
- An input shorter than half a window produces no frames, in both builds.

## RDFT

`av_tx_init(AV_TX_FLOAT_RDFT, inv, 2*window, scale 1)` on the darwin-arm64 reference selects `rdft_r2c_float_c` and
`rdft_c2r_float_c`, each over a complex sub-FFT of length `window`. Which sub-FFT runs depends on the CPU flags:

- **Default.** `fft_sr_float_neon` (`libavutil/aarch64/tx_float_neon.S`). `NeonSplitRadix` runs that routine
  instruction by instruction on a 32 x 4 float32 register file:
  - every `fadd`, `fsub` and `fmul` rounds once to binary32;
  - every `fmla` and `fmls` is one fused multiply-add (`fmaf`: exact product, TwoSum, and a midpoint correction of the
    double sum);
  - the lane moves are exact;
  - the recursion (`bl 32b`), the `x1` walk and the two deinterleave tails follow the labels of the assembly.

  The input map is `ff_tx_gen_split_radix_parity_revtab(len, inv, NULL, 8, 0)`.
- **`-cpuflags 0`.** `fft_float_c` over `fft<n>_ns_float_c` (`CSplitRadix`): a gather permutation
  (`ff_tx_gen_ptwo_revtab`), then the recursive split-radix codelets of `tx_template.c`. In `tx_float.o`, every
  `TRANSFORM` contracts its CMULs as follows:
  - `t1 = fma(a2.re, wre, wim*a2.im)`
  - `t2 = fma(-a2.re, wim, wre*a2.im)`
  - `t5 = fma(a3.re, wre, -(wim*a3.im))`
  - `t6 = fma(a3.re, wim, wre*a3.im)`

The RDFT wrappers follow `tx_float.o` too: CMUL becomes `fnmul` plus `fmadd`, or `fmul` plus `fmadd`. The tables
(`ff_tx_tab_<len>_float`, the RDFT factors and twiddles, the Hann window) use V8 `Math.cos`. They were compared with
the reference for every window in scope.

The two profiles produce different RDFT outputs on most inputs. They rarely change an alignment, but they can:
sparse clicks separate them (the `clicks` input of the differential test). The PCM CLI path therefore passes `scalar`
from `-cpuflags 0` into the chain, and `atempo` picks the matching sub-FFT.

`tools/atempo-probe/rdft-float.c`, linked against the reference `libavutil.a`, records these things for windows 64 to
16384 in both profiles:

- the tables;
- the maps;
- 16 forward and 16 inverse transforms of pseudo-random inputs.

`tests/unit/atempo-rdft.test.ts` regenerates them and compares the sha256 digests in
`tests/fixtures/atempo/rdft-float.json`.

Sample rates whose window falls outside 64 to 16384 (below 792 Hz, or above 393215 Hz) are refused, as
`atempo at <rate> Hz (a <n>-sample window outside the verified 64 to 16384) is not implemented`.

## Chain and CLI

`atempo` is a `clock`/`retime` step on the PCM, G.711 and raw PCM CLI path, like `aloop`:

- It runs on Native input frames, with output time selection and muxing on its actual frame timestamps.
- Its format list is `u8, s16, s32, flt, dbl` (interleaved only). Planar input is converted by the negotiated
  conversion, as Native inserts it.
- It also declares `contentTiming`. The alignment makes frame boundaries depend on the samples, so the planning pass
  that fixes the output size before the output opens decodes the real input instead of silence.

The following are refused:

- FLAC input (`FLAC input to atempo requires additional Native evidence`);
- rate conversion;
- non-stateless neighbours other than clock steps (`atempo with the apad filter is not implemented`);
- chains whose native format merge the model cannot reproduce. For example, `atempo,volume=2` makes Native run atempo
  in `flt`: `atempo with s16 input requires unimplemented format negotiation`.

`-filter_complex` graphs do not include `atempo`.

Memory: `reserve()` declares the ring, both fragments and every float workspace as buffers at the working stride,
plus two frames. At run time, `maxStateBytes` bounds the same bytes.

## Evidence

`tests/differential/atempo.test.ts` compares byte for byte with the pinned reference binary at test time (darwin-arm64,
sha256 `1b86106f...ab92`):

- tempos 0.5, 1.25, 2 and 4, and `atempo=2,atempo=2`, on mono and stereo s16 WAV at 44100 and 48000 Hz, as WAV and
  framemd5, in both profiles (80 rows);
- the profile-separating clicks input (6 rows, after checking that the two Native profiles differ);
- 62 rows covering:
  - u8, s32, f32 and f64 with matching codecs;
  - six channels at 96 kHz;
  - raw input;
  - an input too short to produce a frame;
  - tempos up to 100 on an input ending in a 20-sample frame;
  - output `-t`, `-ss`, `-frames:a` and `-to`, and input `-ss`/`-t`;
  - neighbours (atrim, asetpts, aformat, aloop, areverse, volume, afade);
  - the aiff, au, float WAV, A-law WAV, w64, md5 and framecrc muxers;
  - option forms.
- option errors with Native's statuses;
- refusals before output;
- a resident budget refusal.

`tests/unit/atempo.test.ts` compares the engine with a naive double-precision restatement of the WSOLA core over the
whole input, checks the RDFT cross-correlation against a direct circular correlation, and checks the frame schedule.
There is no workerd, production Cloudflare or linux-x64 evidence. The linux-x64 reference (no NEON codelets, glibc
`cos`, GCC contraction) is not modelled.
