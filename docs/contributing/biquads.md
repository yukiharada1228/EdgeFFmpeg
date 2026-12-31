# Biquad EQ audio filters

`biquad`, `equalizer`, `bass`, `treble`, `bandpass`, `bandreject`, `allpass`, `highpass`, `lowpass`, `lowshelf`, `highshelf` and `tiltshelf` are adapted from pinned FFmpeg 9.0.2 `libavfilter/af_biquads.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). All twelve live in one module, `packages/avfilter/src/audio/biquads.ts`, with the arithmetic support in `packages/avfilter/src/audio/biquads-math.ts`. One registry line exports the twelve descriptors. Provenance is in `packages/avfilter/NOTICE-BIQUADS`.

The scoped subset is the default direct-form-I transform (`transform=di`) with `precision=auto`, which covers every filter's coefficient derivation, all width types, gain, frequency, width, 1-pole and 2-pole shelves and low/high passes, allpass order 1 and 2, `csg`, `normalize`, `mix` and `channels`.

## Options

Each filter takes its AVOptions in source order. Positional values fill them in that order, skipping aliases and constants:

| Filter | Shorthand order |
|---|---|
| `equalizer` | frequency, width_type, width, gain, mix, channels, normalize, transform, precision, blocksize |
| `bass`, `lowshelf`, `treble`, `highshelf`, `tiltshelf` | frequency, width_type, width, gain, poles, mix, channels, normalize, transform, precision, blocksize |
| `bandpass` | frequency, width_type, width, csg, mix, channels, normalize, transform, precision, blocksize |
| `bandreject` | frequency, width_type, width, mix, channels, normalize, transform, precision, blocksize |
| `lowpass`, `highpass` | frequency, width_type, width, poles, mix, channels, normalize, transform, precision, blocksize |
| `allpass` | frequency, width_type, width, mix, channels, normalize, order, transform, precision |
| `biquad` | a0, a1, a2, b0, b1, b2, mix, channels, normalize, transform, precision, blocksize |

Aliases are as in native: `f`, `t`, `w`, `g`, `p`, `m`, `c`, `n`, `a`, `r`, `b`, and `o` for allpass `order`. The defaults are native's too, for example highpass `f=3000:w=0.707`, lowpass `f=500`, bass `f=100:w=0.5`, equalizer `f=0:w=1`. The option scan is the shared `scanTrimOptions` (`ff_filter_opt_parse` / `av_opt_get_key_value`), and a later key wins.

- `AV_OPT_TYPE_DOUBLE` (frequency, width, gain, mix, a0..b2) goes through the av_expr evaluator with the `default`, `max`, `min`, `none` and `all` constants. SI suffixes and arithmetic work (`f=1k`, `f=2*500`, `g=max`). A NaN result fails, then the AVOption range is checked.
- `AV_OPT_TYPE_INT` (width_type, poles, order, transform, precision, blocksize) accepts the unit's constants (`h q o s k`, `di`..`zdf`, `auto s16 s32 f32 f64`) or a decimal integer literal. Other expressions are refused.
- `AV_OPT_TYPE_BOOL` (normalize, csg) accepts the `true/y/yes/enable/enabled/on` and `false/n/no/disable/disabled/off` names, `0`, `1` and the empty string.
- `channels` is `all`, a `channel_layout_map` name (`stereo`, `5.1`, ...) or a `+` list of `channel_names` entries (`FL+FC`). An input channel is filtered when its id in the input layout is selected, as `filter_channel` does. Unselected channels pass through unchanged in the working format.

## Coefficients

`biquadsCoefficients` transcribes `config_filter(outlink, reset=1)` from the pinned darwin-arm64 object code (`.build/reference/libavfilter/af_biquads.o`, Apple clang 21 at `-O3` with the default `-ffp-contract=on`), not only from the C source. Everything is binary64 in the C operation order, with these details:

- `w0 = (frequency * 2π) / sample_rate` and `A = exp2((gain / 40) * M_LOG2_10)` (`ff_exp10`). The gain is doubled first for tiltshelf.
- Bypass: a filter other than `biquad` passes frames through unchanged (after format negotiation) when `w0 > M_PI`, `w0 <= 0` or `width <= 0`. Examples are f above Nyquist, equalizer's default `f=0` and `w=0`. Exactly Nyquist (`w0 == M_PI`) still filters.
- Alpha per width type: h `sin/((f+f)/w)`, k `sin/((f+f)/(w*1000))`, q `sin/(w+w)`, o `sin*sinh(((w*ln2/2)*w0)/sin)`, s `(sin*0.5)*sqrt(fma(A+1/A, 1/w-1, 2))`.
- The fused sites, each with one rounding, as they appear in the object code: the slope term, bass/treble `beta = sqrt((A*A+1) - (A-1)^2)` (`fmadd` then `fmsub`), equalizer `1 ± alpha*A`, every shelf `(A+1) ± (A-1)cos` and `... ± beta*alpha`, the 2-pole shelf `b1` inner terms, and the 1-pole shelf `n*n-1`, `alpha1`, `beta0`, `beta1`, `a0`, `b0` and `b1` (`fnmadd` for the low shelf).
- The compiler rewrites the low shelf's `-sin(w0/2 + M_PI_4)` as `sin(-M_PI_4 - w0/2)`. That is the argument passed to libm.
- After the per-type formulas: everything is divided by `a0`; `normalize` scales `b` by `(a0+a1+a2)/(b0+b1+b2)` when `|b0+b1+b2| > 1e-6`; tiltshelf divides `b` by `A`. The kernel then reads `-a1`, `-a2` (`fneg`, so a zero becomes `-0`), `b0..b2`, `wet = mix` and `dry = 1 - wet`. s16p and fltp use float32 versions (`a_float`/`b_float`), and s32p and dblp use binary64.

## libm

`config_filter` calls `sin`, `cos`, `tan`, `exp`, `exp2` and `sinh` from the platform libm (macOS `libsystem_m` for the pinned reference). That libm is not correctly rounded, and it is not open source. A probe of 20 million random arguments per function and domain against MPFR (`tools/libm-probe/libm-error.c`) gave these maximum errors in result ulps:

| Function | Domain | Max error | Bound used |
|---|---|---|---|
| sin | [-0.8, π] and small magnitudes | 0.8696 | 0.95 |
| cos | [-0.8, π] and small magnitudes | 0.8741 | 0.95 |
| tan | [0, π/2] and small magnitudes | 2.7951 | 3.5 |
| exp | [-π, 0] and small magnitudes | 0.5176 | 0.75 |
| exp2 | [-300, 300] and small magnitudes | 0.5146 | 0.75 |
| sinh | (0, 1), [1, 709] and small magnitudes | 0.5298 | 0.75 |

The mismatch rate against correct rounding is about 3.7% for sin, 4.5% for cos and 38% for tan. Ports of fdlibm (V8's `Math.sin`) and FreeBSD msun, with or without FMA contraction, differ from it in about 4% of arguments, so neither is a usable model.

The port therefore does not guess libm results. `biquads-math.ts` computes each reference value in double-double: Cody-Waite reduction with triple-double π/2 and ln 2, then Taylor series. All doubles within the bound of that value are admissible native results. Only the trivial exact cases return a single value: sin/tan/sinh of 0, cos/exp of 0 and exp2 of an integer. Every other finite argument has a transcendental or irrational result. `everyLibmOutcome` re-runs the coefficient derivation for every combination of admissible results. Repeated calls with the same argument return the same value, as the deterministic native libm does.

`biquadsKernel` accepts a configuration only if every combination gives the same kernel coefficients in the working precision. Otherwise it refuses: `<filter> coefficients at <rate> Hz in <float|double> precision depend on the rounding of the platform libm, which is not reproduced`. The refusal comes from `reserve()`, which now receives the step's working format (`AudioReservationContext.workingFormat`), so the CLI refuses before the output opens. A refusal from `stream()` is the fallback for direct `process()` calls.

In practice:

- In float32 (s16p, fltp), the libm uncertainty disappears in the float rounding. A sweep of 20000 random configurations (all types, width types, poles, orders, gains, 8000 to 48000 Hz) refused 2. Sub-hertz cutoffs such as `lowpass=f=0.5` at 44100 Hz are refused because `1 - cos(w0)` stays within the uncertainty.
- In binary64 (s32p, dblp), about 90% of configurations are refused. Rounding-independent coefficients run byte-exact: explicit `biquad` coefficients, bypassed configurations, the Nyquist cases (`cos(M_PI)` is -1 in every admissible result) and some others (`highpass` at 8000 Hz, `bass` at 44100 Hz). Reproducing the other binary64 cases needs a bit-exact model of Apple's libm, which is out of scope.

## Kernel

`BiquadsEngine` runs `BIQUAD_FILTER(name, type, ftype, ...)` with `disabled = 0` as the object code does. Samples go in pairs. Each output is `mul(b1, i1)` followed by four `fmadd` steps (`i2*b2`, `in*b0`, `o2*a2`, `o1*a1`, with the roles swapped for the second sample of the pair). The odd last sample uses `in*b0`, `i2*b2`, `o1*a1`, `o2*a2`. The blend is `fma(o, wet, dry*in)`. s16p and fltp compute in float32 with `fusedMultiplyAddFloat`, and s32p and dblp in binary64 with `fusedMultiplyAddDouble`.

Both emulations are exact. Float32 uses the exact binary64 product and a 2Sum, corrected only on a float32 midpoint. Binary64 uses Dekker's product and the Boldo-Melquiond round-to-odd sum of three, with operands outside [2^-900, 2^900] falling back to swresample's BigInt `fusedMultiplyAdd`. Integer formats clip at `INT16`/`INT32` limits and truncate like `fcvtzs` (NaN becomes 0). The per-channel cache `[i1, i2, o1, o2]` starts at zero, carries across frames, and is checkpointable through `snapshot()`/`restore()`.

## Formats and paths

- `formats()` is `query_formats`' `auto_sample_fmts`: `['s16p','s32p','fltp','dblp']`. The negotiation model gives native's picks: u8/s16 to s16p, s32 to s32p, flt to fltp, dbl to dblp, and `highpass,volume=0.5` runs in fltp.
- Paths: the PCM CLI path (raw and WAV input; framecrc, WAV and raw output; input and output `-ss`/`-t`/`-to`/`-frames:a`), the direct `compileAudioFilterChain(...).process()` stream, and workerd with R2 input and output.
- Capabilities: no generated output, so the chain derives `reframes` for this stream step. `allocatesFrames` is set. There is no rate conversion, because the native list blocks it. `flacInput` is false, so FLAC input is refused before decoding. `reserve()` declares one frame and 32 bytes of state per channel.

## Refused forms

All of these are refused before output opens:

- `transform` other than `di`, explicit `precision` other than `auto`, and `blocksize` above 0. Native accepts them.
- `enable=` timelines and the other generic options (`threads`, `thread_type`, `extra_hw_frames`). Runtime commands (`process_command`) have no audio command path.
- Quoted or escaped option text, integer-option expressions, and `channels` values outside the forms above (masks, `3c`, `AMBI`/`USR`/custom names, `FL|FR`). Native silently filters no channel for an unparsable string.
- Input layouts without a native-order mask (`-guess_layout_max 0`, or more channels than a default layout).
- Non-finite coefficients (`biquad` with `a0=0`).
- libm-dependent coefficients, as above.
- FLAC input and automatic sample-rate conversion around the filter.

Native range errors are refused with messages that name the filter and option.

Not compared: NaN payloads from unstable filters, the clipping warnings native prints, and the linux/x64 reference (glibc libm, no contraction).

## Evidence

- `tests/unit/biquads.test.ts`:
  - parsing, defaults, shorthand, aliases and refusals with exact messages;
  - negotiation, capabilities, reservations, and the `reserve()` refusal with the working format;
  - channel selection;
  - an independent restatement of `config_filter` for all twelve types, compared bit for bit, with coefficient edge cases: Nyquist, bypass, q extremes, 0 dB 1-pole shelves, `a0=0`;
  - the libm model: double-double references against 300-bit mpmath values, and observed libsystem_m results (including the probe's worst arguments) admitted as candidates;
  - the FMA emulations against the BigInt reference on random and adversarial operands;
  - the kernel against a naive restatement in every working format across odd frame splits, including clipping;
  - checkpoint snapshot/restore;
  - streaming continuity across frame boundaries.
- `tests/differential/biquads.test.ts` (darwin-arm64 only; byte-exact against `.build/reference/ffmpeg` with `-cpuflags 0` at test time):
  - 528 float-path framecrc runs: every filter twice, s16le/f32le at 1/2/6 channels and 8000/44100/48000 Hz, plus u8;
  - 224 binary64 runs: 64 byte-exact, 160 refused before output;
  - 258 option-form, channel-selection and edge-case runs: 256 byte-exact, plus two sub-hertz libm refusals;
  - 280 chain runs with volume, aformat, asetnsamples, two biquads in series and time selection;
  - 48 WAV/raw file outputs from WAV/raw inputs, including 6-channel WAV;
  - native-status checks for 23 refusals and rate conversion.
- `tests/workers/biquads-r2.test.ts`: 42 byte-exact workerd runs with R2 input and output (framecrc and WAV, mono/stereo/6 channels, chains), plus refusals that open no R2 output.

The libm probe, `tools/libm-probe/libm-error.c`, is a short C program linking MPFR (`clang -O2 -I/opt/homebrew/include tools/libm-probe/libm-error.c -L/opt/homebrew/lib -lmpfr -lgmp`, run with the sample count). For random arguments in each domain it computes `|libm(x) - mpfr(x)| / ulp(libm(x))`, where `ulp` is the binade spacing (`frexp` exponent minus 53). Rerunning it on another macOS release is the way to re-validate the bounds in `libmErrorBound`.
