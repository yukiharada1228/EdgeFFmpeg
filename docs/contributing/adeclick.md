# adeclick and adeclip

`adeclick` and `adeclip` (FFmpeg `libavfilter/af_adeclick.c`, pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) repair audio by autoregressive (AR) interpolation. Each window of `window` ms is modelled by an AR predictor (Levinson-Durbin). `adeclick` flags samples whose prediction residual exceeds `threshold` times the residual deviation, and `adeclip` flags samples at the top of a dominant magnitude histogram bin. The flagged samples are re-estimated by solving the AR normal equations, and the windows are recombined by overlap-add or overlap-save.

Both filters are in `packages/avfilter/src/audio/adeclick.ts`, with two descriptors and one registry line. The window table is built in `packages/avfilter/src/audio/declick-window.ts`. Provenance is in `packages/avfilter/NOTICE-ADECLICK`.

## Syntax

| Option | Alias | Type | Default (adeclick / adeclip) | Range |
|---|---|---|---|---|
| `window` | `w` | double (ms) | 55 | 10 - 100 |
| `overlap` | `o` | double (%) | 75 | 50 - 95 |
| `arorder` | `a` | double (% of the window) | 2 / 8 | 0 - 25 |
| `threshold` | `t` | double | 2 / 10 | 1 - 100 |
| `burst` | `b` | double (adeclick only) | 2 | 0 - 10 |
| `hsize` | `n` | int (adeclip only) | 1000 | 100 - 9999 |
| `method` | `m` | int: `add`/`a` (0), `save`/`s` (1) | `add` | 0 - 1 |

The values go through the shared AVOption setters (`parseAudioSourceOptions`), so they behave as `av_opt_set` does:
- The positional order is the AVOption table with aliases skipped: window, overlap, arorder, threshold, burst (or hsize), method.
- Numbers are `av_expr` expressions evaluated with the reference host's numeric profile.
- An int takes `llrint` of the value after the range check.
- `a` as a key names `arorder`. As a `method` value it is the overlap-add constant.
- Native's error text is kept: `Value 9.000000 for parameter 'w' out of range [10 - 100]`, and `Option not found` for `burst` on adeclip or `hsize` on adeclick.

Refused before any output is opened:

| Input | Message | Native |
|---|---|---|
| `enable=…` (timeline) | `adeclick timeline enable is not implemented` | accepts (`AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL`) |
| `threads=…` and the other AVFilterContext options | `adeclick option threads is not implemented` | accepts |
| quoted or escaped values | `Quoted or escaped adeclick options are not implemented` | accepts |
| out-of-range values, unknown options | native's messages | rejects |
| `-ar` after the filter | `adeclick with sample rate conversion is not implemented` | accepts |
| FLAC input | the chain's FLAC evidence refusal | accepts |

Neither filter has a `process_command`, and the audio chain has no runtime command interface.

## Geometry, frames and the FIFO

`config_input` truncates each double to int:
- `window_size = max(100, rate*window/1000)`;
- `ar_order = max(window_size*arorder/100, 1)`;
- `nb_burst_samples = window_size*burst/1000`;
- `hop_size = max(1, window_size*(1 - overlap/100))`;
- `overlap_skip`, which is `(window_size - hop_size)/2` for overlap-save and 0 otherwise.

`activate()` consumes `window_size`-sample frames, the last of them partial, into a FIFO that starts with `overlap_skip` zeros. Each full window (FIFO size ≥ `window_size`) produces one `hop_size` frame and drains `hop_size` samples. At EOF, `samples_left = FIFO size - overlap_skip`. Frames of `min(hop_size, samples_left)` samples follow until it is exhausted, so every input sample comes out exactly once.

These EOF windows peek fewer than `window_size` samples. The rest of `s->in` keeps the previous window's samples, as `av_audio_fifo_peek` leaves it. Output timestamps run from the first input timestamp in `hop_size` steps. `count()` keeps the sample count and regroups packets into `hop_size` samples, and `packetSpan(step, rate)` gives that span to the PCM framing. Output `-ss`, `-t`, `-to` and `-frames` therefore select on the filtered frames.

Timeline enable is refused, so every enabled flag is 1. The port still keeps `s->enabled`'s high-water mark. That buffer is both the staging area for the efifo and the peek target, and the efifo has no entries for the `overlap_skip` zeros. When the whole input is shorter than one window, flagged positions at or past the input length therefore keep their original samples, as on the reference.

## Window table

`window_func_lut` is the convolution of a `window_size - hop_size` rectangle with a `hop_size` rectangle. It is computed through a `tx_size = 1 << (32 - clz(window_size))` point `AV_TX_DOUBLE_RDFT` pair and scaled by `1/(window_size - hop_size)`. Double transforms have no aarch64 assembly, so the reference runs the C codelets:
- `rdft_r2c_double_c` and `rdft_c2r_double_c`;
- over `fft_double_c`, the ptwo gather;
- and the `fft<n>_ns_double_c` split-radix codelets.

`DoubleRdft` ports these with the `ff_tx_tab_<n>_double` and RDFT twiddle tables from `darwinCos` (libsystem_m `cos`). Every `CMUL` contracts as in `tx_double.o`: one rounded product and one fused multiply-add. `af_adeclick.o` contracts the spectrum product to `re = fma(re0, re1, -(im0*im1))` and `im = fma(re0, im1, im0*re1)`.

During development, `declickWindow` matched the pinned reference `libavutil.a` bit for bit on 300 random (window, hop) pairs covering every `tx_size` from 128 to 32768. The unit test pins five digests.

## Arithmetic

The double operations follow `af_adeclick.o`, which is Apple clang -O3 with `-ffp-contract=on`, read from the object code:
- **Reductions.** Every `value += a*b` reduction (the autocorrelations, Levinson's epsilon, click detection) is vectorised without reassociation. The first `count & ~7` products are rounded separately and added in order, and the scalar remainder is one `fmadd` per term (`dotProduct`).
- **Levinson-Durbin.** `k0 = -r1/r0` and `alpha = -(fma(k0, k0, -1) * r0)`. Then, per order, `k[i] = -eps/alpha`, `k[j] = fma(k[i], a[i-j-1], a[j])` and `alpha = -(fma(k[i], k[i], -1) * alpha)`.
- **Factorization.** `value -= m[jj]*m[ij]*m[ij]` is `fma(-(m[jj]*m[ij]), m[ij], value)`, and likewise for the off-diagonal updates. An exact zero pivot returns -1.
- **Substitution.** The forward substitution uses a vectorised prefix of negated products, then `fmsub`. The back substitution and the interpolation right-hand side are all `fmsub`.
- **Overlap-add.** `buf = fma(dst, w, buf)`.
- **adeclip histogram.** The bin is `(unsigned)(fmin(|x|, 1) * (hsize - 1))`. The top occupied bin above 1 is compared with its lower neighbour as `count/max(neighbour, 1) > threshold`.

The interpolation matrix is banded: the error indices are distinct and sorted, so entries more than `ar_order` positions apart are +0. The factorization evaluates only the band, and this is exact bit for bit:
- Every L entry below the band is `+0 / pivot`, stored directly with that sign.
- The skipped terms inside the band are signed zeros added to a nonzero or +0 partial sum, so they change nothing. They are evaluated when the sum starts at -0.
- A non-finite value anywhere sends the matrix through the plain dense loop.

The unit test's dense restatement checks this on every path.

A zero pivot makes `filter_channel` return early, and `ff_filter_execute` ignores the error. That channel's hop then stays silent, and its overlap buffer is neither accumulated nor shifted, which the port reproduces.

Non-finite input samples are refused (`Non-finite adeclick input is not yet supported`). An interpolation system larger than the state/frame allocation limit fails explicitly. Output frames are new `dblp` allocations.

## Negotiation and memory

- `formats()` is `['dblp']` (`FILTER_SINGLE_SAMPLEFMT`). `tests/differential/audio-format-negotiation.test.ts` checks both lists next to every neighbour.
- `reserve()`: one output frame, a three-window FIFO per channel, and the per-channel window, detection and AR arrays.
- The uninit INFO line (`Detected clicks in N of M samples`) is not printed.

## Evidence

`tests/unit/adeclick.test.ts` (6 tests):
- syntax, positional order, method constants, expressions and refusal messages;
- geometry, packet spans, counts and formats;
- the window table against five digests from the reference `libavutil.a` and against a naive trapezoid convolution;
- the `count & ~7` reduction rule;
- output against an independent restatement of the C file, bit for bit. The restatement uses a flat FIFO array, explicit `s->in`/`s->enabled`/`s->buffer`, the dense factorization, and normalizer-math's separate `fma` implementation. It covers eleven cases: both detectors, both methods, window extremes, odd and one-sample frame splits, inputs shorter than a window, exactly one window, and one sample;
- refusals of unstable formats, non-finite samples, budgets, other working formats and cancellation.

`tests/differential/adeclick.test.ts` runs `.build/reference/ffmpeg` (`-cpuflags 0`) at test time and compares bytes exactly:
- **81 adeclick comparisons.** Nine option sets × s16/f32/f64 raw input (stereo 44.1 kHz, mono 48 kHz, stereo 22.05 kHz) × s16 framecrc / f32 / f64 framemd5.
- **26 adeclip comparisons.** Six option sets × clipped s16 stereo and f32 mono × s16/f32, plus adeclip on impulsive noise and adeclick on clipping.
- **75 comparisons on WAV input.** Eight chains under six output selections, three input selections, and 1-, 700-, 2425-, 2426-, 4850-sample and empty inputs.
- **20 file comparisons.** WAV, AIFF and raw output from WAV and raw input.
- **14 refusals.** Each asserts native's exit status, and none writes output.

The byte tests are gated to darwin-arm64: `cos` and the contraction sites are those of the pinned build.

## Unsupported

- Timeline `enable` (native supports it) and the AVFilterContext options.
- Non-finite input samples, FLAC input, and automatic sample-rate conversion after the filter.
- The uninit log line.
- Byte parity against references with another libm or other contraction (for example linux/x64) is not claimed.
