# compand compressor/expander

The bounded linear audio chain accepts `compand`, adapted from `libavfilter/af_compand.c` at the pinned FFmpeg 9.0.2 commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8` (provenance in `packages/avfilter/NOTICE-COMPAND`). The descriptor is `packages/avfilter/src/audio/compand.ts`, a stream step registered with one line in `packages/avfilter/src/audio/registry.ts`. This is partial compatibility for the raw PCM, WAV and framecrc CLI paths and for direct `compileAudioFilterChain(...).process()` use, reproducing the pinned macOS arm64 reference. FLAC input is refused before decoding.

```sh
npm run ffmpeg -- --root ./media -- -i /input.wav -af 'compand=.3|.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2' /companded.wav
```

## Syntax

`compand[=attacks:decays:points:soft-knee:gain:volume:delay]`, positionally in that order or by name.

| Option | Type | Range, default |
|---|---|---|
| `attacks`, `decays` (s) | string, `' '`/`'|'` separated | `0`, `0.8` |
| `points` (dB) | string of `x/y` pairs | `-70/-70\|-60/-20\|1/0` |
| `soft-knee` (dB) | `AV_OPT_TYPE_DOUBLE` | [0.01, 900], 0.01 |
| `gain` (dB) | `AV_OPT_TYPE_DOUBLE` | [-900, 900], 0 |
| `volume` (dB) | `AV_OPT_TYPE_DOUBLE` | [-900, 0], 0 |
| `delay` (s) | `AV_OPT_TYPE_DOUBLE` | [0, 20], 0 |

List parsing follows `config_output()`: `count_items` counts one item more than the `' '` and `'|'` characters, `av_strtok(" |")` reads at most `min(count, channels)` attacks and decays (the rest are ignored, never parsed), the last value fills the remaining channels, a missing token or a negative value fails, and the attack and decay counts must match. Every token actually read must be a plain decimal (`sscanf("%lf")` would also take hexadecimal, `inf`/`nan` and trailing text; those are refused). Points must be `x/y` decimals with non-decreasing `x`.

## Kernel

The transfer function is built once per stream exactly as `config_output()` does: the points shifted into `segments[2*(i+1)]`, the optional `0,0` slot, the tail-off segment `S(0).x = S(1).x - 2*curve_dB`, colinear joins (the C test `if (fabs(g1 - g2))` is true for NaN, so segments whose `g1`/`g2` products overflow to `inf*0` or `inf-inf` stay unjoined), gain and `M_LN10/20` scaling of every even slot, then the soft-knee loop over every segment slot (including the zeroed padding slots, whose `0/0` coefficients become NaN exactly as natively), `in_min_lin`/`out_min_lin`, the per-channel `attack/decay = 1 - exp(-1/(sample_rate*t))` (or 1 below one sample) and `volume = ff_exp10(volume/20) = exp2(M_LOG2_10 * volume/20)`.

Per sample, `update_volume` and `get_volume` run in `dblp`; the reference object code fuses `cp->volume + delta * coefficient` and both multiply-adds of `cs->y + in_log * (cs->a * in_log + cs->b)`, and the soft-knee `L(2) ± r*cos/sin` and `out1/in1 - a*in1` updates. These are restated with single-rounding fused multiply-adds (`fma` in `darwin-libm.ts`: an error-free-transform fast path with the exact BigInt `fusedMultiplyAdd` as fallback, equal on every tested input).

### Host libm

`af_compand.o` calls `log` and `exp` per sample and `atan2`, `hypot`, `__sincos_stret` (clang merges `sin`/`cos`), `exp` and `exp2` while configuring. V8's `Math.exp`/`Math.log` (fdlibm) differ from the macOS arm64 libm on roughly 10% / 0.5% of inputs, so `darwin-libm.ts` restates those six `libsystem_m.dylib` (Libm-3312.1) entry points instruction by instruction, with the `__sincos_stret` and `atan2` constants in `darwin-libm-data.ts` (`exp`, `exp2` and `log` are the shared reproductions also used by the other audio filters). They matched the host library bit for bit on 3 million `exp`/`log` inputs and 400 thousand `exp2`/`atan2`/`hypot`/`sincos` inputs, including special values. `__sincos_stret` is restated for its Cody-Waite range (|x| < 524288.6); larger arguments throw, and `atan2` results never leave [-π, π]. The Linux x86_64 glibc reference and other macOS Libm versions are not reproduced: the compand differential suite runs on macOS arm64 only.

### Delay

`delay_samples = (int)(delay * sample_rate)`. With `delay_samples <= 0` frames keep their size and timestamp (`compand_nodelay`). Otherwise `compand_delay` holds `delay_samples` per channel in a ring, emits a frame only once the ring is full (the first output frame is shortened), stamps frames on a continuous clock from the first input timestamp, and at end of input `compand_drain` emits the held samples in frames of at most 2048 with the last volume. The step then declares `generatesOutput`, and `count()` describes the packets as the input sections clipped by the held samples plus a trailing 2048-sample drain of `min(input, delay_samples)` samples.

## Negotiation

`formats()` is `['dblp']`. Automatic sample-rate conversion around the step is refused (`compand with sample rate conversion is not implemented`).

## Refused forms

- Native errors: `Transfer function input values must be increasing.`, `Invalid and/or missing input/output value.`, negative or missing attacks/decays, `Number of attacks 2 differs from number of decays 1.`, out-of-range doubles, unknown options, and `Timeline ('enable' option) not supported with filter 'compand'`.
- Native accepts, not implemented: option expressions and SI suffixes, list tokens with hexadecimal, `inf`/`nan` or trailing text.
- A delay ring above the buffer budget, unstable formats, cancellation. Non-finite output samples (for example `gain=900` overflowing to infinity) are bit-exact in `f64` output; their conversion to integer or `f32` is refused by the shared PCM conversion.

## Evidence

- `tests/unit/audio-darwin-libm.test.ts`: 144 recorded host-libm results (the `exp`/`log` inputs all differ from V8 `Math`), special-value branches, and 20,000 fused multiply-adds against the exact BigInt FMA.
- `tests/unit/compand.test.ts`: option parsing and refusals; an independent naive restatement of `config_output()` and `get_volume()` (C structs and the `S()`/`L()` macros, exact BigInt FMA) compared slot by slot over 10 transfer functions and 400 volumes each; channel coefficients and `delay_samples`; the nodelay, delay and drain loops against a restated whole-input loop, with frame sizes and timestamps; packet plans, capabilities and reservations.
- `tests/differential/compand.test.ts` (pinned macOS arm64 reference `1b86106f…ab92`, macOS arm64 only): 557 byte-exact comparisons over the same five lavfi `sine`/`amix`/`join` sources as [alimiter](alimiter.md) (mono/stereo/5.1, s16/s32/f32/f64), into f64le raw, s16/f32/f64 WAV files and framecrc: 12 transfer-function option sets, `gain=900` infinities in f64, 6 delay settings including delays longer than the input, output `-t/-ss/-to/-frames:a`, composed chains, short and empty inputs. 22 refusals are checked with native status and no output file.
