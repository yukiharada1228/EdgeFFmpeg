# Modulation audio filters: tremolo, vibrato, aphaser

`tremolo`, `vibrato` and `aphaser` are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`): `libavfilter/af_tremolo.c`, `af_vibrato.c`, `af_aphaser.c` and the shared `generate_wave_table.c`. The modules are `packages/avfilter/src/audio/tremolo.ts`, `vibrato.ts` and `aphaser.ts`. `modulation.ts` holds the shared option syntax, the `ff_generate_wave_table` port and the libm guard. There is one registry line per filter. Provenance is in `packages/avfilter/NOTICE-MODULATION`. The GitHub issue is #86.

## Options

| Filter | Shorthand order and defaults | Ranges |
|---|---|---|
| `tremolo` | `f=5`, `d=0.5` | f [0.1, 20000], d [0, 1] |
| `vibrato` | `f=5`, `d=0.5` | f [0.1, 20000], d [0, 1] |
| `aphaser` | `in_gain=0.4`, `out_gain=0.74`, `delay=3`, `decay=0.4`, `speed=0.5`, `type=triangular` | in_gain [0, 1], out_gain [0, 1e9], delay [0, 5] ms, decay [0, 0.99], speed [0.1, 2], type 0..1 |

- The option scan is the shared `scanTrimOptions` (`ff_filter_opt_parse`). Positional values come first, in AVOption order, and a later key wins.
- Doubles go through the av_expr evaluator with the `default`, `max` and `min` constants, so `f=1k/100` and `d=max` work. A NaN result fails, then the range is checked.
- aphaser `type` is an int. It accepts `triangular`/`t` (1), `sinusoidal`/`s` (0) or a decimal literal in range.
- Range errors and unknown options fail before output, with messages that name the filter and the option.
- `enable=` fails differently by filter. tremolo and vibrato have `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC`, so native accepts `enable=`, and here it is refused as unimplemented (`<filter> timeline enable is not implemented`). aphaser has no timeline flag, so native fails too, and the message matches native: `Timeline ('enable' option) is not supported with filter aphaser`.
- The generic options `threads`, `thread_type` and `extra_hw_frames` are refused, and so is quoted or escaped option text.

## Arithmetic

Everything is transcribed from the pinned darwin-arm64 objects (`.build/reference/libavfilter/af_tremolo.o`, `af_vibrato.o`, `af_aphaser.o`, `generate_wave_table.o`, built by Apple clang at `-O3` with `-ffp-contract=on`), not only from the C source. Every `fmadd` the compiler emitted is computed with one rounding (`fusedMultiplyAddDouble`, see [biquads](biquads.md)). `lrint` is round-half-even.

- **ff_generate_wave_table**:
  - `phase_offset = (uint32)fma(phase / M_PI * 0.5, table_size, 0.5)`, and `point = (i + phase_offset) % table_size` in uint32.
  - WAVE_SIN computes `sin(((point/size) + (point/size)) * M_PI)`, then `d = (s + 1) * 0.5`.
  - WAVE_TRI computes `d = (point + point) / size`, then picks the quarter from the uint32 quotient `4*point/size`. `4*point` wraps for points at or above 2^30, as in C.
  - The scaling is `fma(d, max - min, min)`. The S32 table adds `±0.5` and saturates with `fcvtzs`.
- **tremolo**:
  - `table_size = lrint(sample_rate / f + 0.5)`.
  - `offset = 1 - d * 0.5`.
  - `table[i] = fma(sin(2π * (env - trunc(env))), 1 - |offset|, offset)`, where `env = f * i / sample_rate + 0.25`. The compiler turns `fmod(x, 1.0)` into `x - trunc(x)`, and the vectorised loop computes the same values.
  - `filter_frame` multiplies every channel of a packed dbl sample by `table[index]`. The index advances per sample, wraps at the table size and carries across frames.
- **vibrato**:
  - `buf_size = lrint(fma(sample_rate, 0.005, 0.5))`. That is 40 at 8000 Hz, 221 at 44100 Hz and 240 at 48000 Hz (240.5 rounds to even).
  - The wave table is `ff_generate_wave_table(WAVE_SIN, DBL, wave_table_size, 0, buf_size - 1, 3π/2)`.
  - Per sample: `modf(d * wave)` gives the integer and decimal parts. `samp1 = buf_index + integer` and `samp2 = samp1 + 1`, each wrapped once. The output is `fma(decimal, buf[samp2] - buf[samp1], buf[samp1])`, and then `buf[buf_index] = src`.
  - Native allocates the delay line with `av_malloc_array` and never initialises it, so the first `buf_size` outputs read uninitialised memory. Every compared native run read zeros there, and the port starts from zeros.
- **aphaser**:
  - `delay_buffer_length = (int)fma(delay * 0.001, sample_rate, 0.5)`. A value of 0 or less fails like native's "delay is too small", for example `delay=0`, or `delay=0.05` at 8000 Hz.
  - `modulation_buffer_length = (int)(sample_rate / speed + 0.5)`. The modulation table is `ff_generate_wave_table(type, S32, length, 1, delay_buffer_length, π/2)`.
  - Per sample: `v = fma(src, in_gain, buffer[(delay_pos + mod) mod len] * decay)`. Then `delay_pos` advances, `buffer[delay_pos] = v`, and the output is `v * out_gain` in the sample type.
  - The conversions follow the object code. dbl is stored as is. flt is rounded with `fcvt`. s32 saturates through `fcvtzs`. s16 saturates to int32 through `fcvtzs` and keeps the low 16 bits (`strh`), so out-of-range s16 output wraps.
  - The planar and packed kernels give the same values. The delay buffer starts at zero (`av_calloc`).

## libm

All three filters call the platform `sin()` (macOS libsystem_m for the pinned reference). That libm is not correctly rounded and is not reproduced. The filters reuse the [biquads](biquads.md) model: a double-double reference value, with every double within 0.95 ulp of it treated as an admissible native result.

`tools/libm-probe/modulation-sin.c` checks that bound at the filters' own arguments against MPFR. It covers every wave-table point for 18 table sizes (1.2 million arguments, maximum error 0.847 ulp), every tremolo entry for 12 frequencies at 5 rates (3.1 million arguments, maximum 0.858 ulp), and 5 million uniform arguments in [π, 2π), a half period that `libm-error.c` does not cover (maximum 0.859 ulp).

Each filter handles the uncertainty differently:

- **aphaser** stores integers. The table is evaluated for every admissible sin, and a configuration is refused (`aphaser sinusoidal modulation at <rate> Hz depends on the rounding of the platform libm, which is not reproduced`) if any entry's integer changes. None of 336 sinusoidal configurations was refused (8 rates from 8000 to 96000 Hz, 7 speeds, 6 delays). The triangular table is exact.
- **tremolo and vibrato** keep doubles, and most entries are uncertain. tremolo's default table at 44100 Hz has 1,508 uncertain gains out of 8,820, and vibrato's has 4,316 uncertain offsets. The port emits the value from the correctly rounded sin. It accepts the configuration only when the step's value path (`AudioValuePath`, see [the audio filter registry](audio-filter-registry.md)) ends in u8 or s16. That means every later step only converts or moves samples, there is no channel conversion or rate insertion after the chain, and the encoder format is u8 or s16. Then `LibmGuard` converts every uncertain sample's emitted value and each alternative along that path, using the chain's own conversions, and fails the run if any converted sample differs. Otherwise the configuration is refused from `reserve()`, before output opens, with `<filter> at <rate> Hz depends on the rounding of the platform libm, which is not reproduced, unless its output is only converted to u8 or s16`. Tables without uncertain entries always run in every output format, for example depth 0, or a one-entry tremolo table holding `sin(π/2)`.

Why u8 and s16 only: an alternative gain changes a tremolo output by about `|src| × 2^-53`, and an alternative vibrato offset changes the output by at most `2^-45 × |buf[samp2] - buf[samp1]|`. For s16, an s16 step is 2^-15, so a converted sample can change only if the exact value lies within that distance of a rounding midpoint. In practice that never happens (it is about 2^-38 per tremolo sample). For flt and s32, a change would be about one in 10^9 (tremolo) or one in 10^6 to 10^8 (vibrato) per sample. That would fail long runs partway through, after output has opened, so those formats are refused up front.

The guard has never failed in the differential runs. If it does fail, the failure comes mid-stream, after output has opened, with `<filter> output depends on the rounding of the platform libm, which is not reproduced`. It never emits unproven bytes.

## Formats, paths and capabilities

- `formats()`:
  - tremolo is `['dbl']` (FILTER_SINGLE_SAMPLEFMT DBL).
  - vibrato is `['dblp']`.
  - aphaser is `['dbl','dblp','flt','fltp','s32','s32p','s16','s16p']`. Each input format is kept, and u8 becomes s16.
- `tests/differential/audio-format-negotiation.test.ts` now includes the aphaser list. Its single-filter chains negotiate natively on every input.
- Paths:
  - the PCM CLI path, with raw and WAV input, framecrc, WAV and raw output, and input and output `-ss`/`-t`/`-to`/`-frames:a`;
  - chains with volume, aformat, asetnsamples, anull, apad, afade and each other;
  - the direct `compileAudioFilterChain(...).process()` stream. Direct use without an encoder format leaves tremolo/vibrato output unquantized, so uncertain tables are refused there.
- Capabilities: the filters are stream steps with no generated output, so the chain derives `reframes`. `allocatesFrames` is set. There is no rate conversion, because the native lists block it. `flacInput` is false, so FLAC input is refused before decoding. `reserve()` declares one frame, plus the table (and its uncertain entries) and the delay lines as exact state.
- Tables are computed once per step and sample rate. The largest tables (`f=0.1` or `speed=0.1` at 48000 Hz, 480,000 entries) take about 2 s, and a table larger than one frame allocation is refused.

## Refused forms

All of these are refused before output opens:

- `enable=` on tremolo/vibrato, runtime commands and the generic filter options. Native accepts them.
- Uncertain tremolo/vibrato tables whose output is not only converted to u8 or s16. That covers flt, s32 and dbl encoders, later arithmetic such as `tremolo,volume=0.5` or `tremolo,vibrato`, `-ac` conversion, and direct API use.
- Packed s16/s32 aphaser with 8 or more channels, when `in_gain × full scale × out_gain / (1 - decay)` can reach 2^31. In that case native's vectorised loop converts through int64 whenever its runtime alias checks pass, which differs from the scalar int32 saturation. Ordinary gains are accepted. 8- and 12-channel packed runs are compared byte for byte.
- Sinusoidal aphaser tables that depend on libm (none observed).
- Automatic sample-rate conversion around the filters, and FLAC input.
- Chains the shared negotiation model refuses, such as `aphaser,tremolo` or `aphaser,volume=0.5` on s16 input (`aphaser with s16 input requires unimplemented format negotiation`).

Not compared: the clipping warnings aphaser's `init` prints, and the linux/x64 reference (glibc libm, no contraction). The conversion of out-of-range doubles to integer encoder formats (for example aphaser `out_gain=1e9` in dbl, then s16 output) is outside the implemented conversion profile, and that refusal happens mid-stream in the shared converter.

## Evidence

- `tests/unit/modulation.test.ts` covers:
  - parsing (defaults, shorthand, expressions, constants) and refusals with exact messages;
  - `generateWaveTable` against an independent restatement of `generate_wave_table.c` with BigInt fma, where every candidate sin's entry is admitted;
  - observed libsystem_m sin results at the probe's worst arguments and at tremolo/wave-table arguments, admitted as candidates;
  - table sizes and lrint ties;
  - negotiation, reservations and the value-path refusals;
  - `LibmGuard` on crafted midpoints;
  - C-loop restatements of tremolo, vibrato and both aphaser macros in all 8 formats across odd frame splits, including s16 wrap and s32 saturation;
  - unstable formats, allocation limits, cancellation and empty input.
- `tests/differential/modulation.test.ts` runs on darwin-arm64 only. It compares byte for byte with `.build/reference/ffmpeg` at test time, using `-cpuflags 0`:
  - 403 framecrc runs into s16/u8 output: 13 configurations over s16/s32/f32/u8 input, 1/2/6 channels and 8000/44100/48000 Hz;
  - 192 runs into s32/f32/f64 output: 90 byte-exact (every aphaser configuration, depth-0 tremolo/vibrato and a one-entry tremolo table) and 102 refused before output;
  - 117 option and edge-case runs, including 441,000-entry tables, the smallest aphaser delay, wrapping/saturating integer outputs and infinite float outputs;
  - 64 aphaser runs in each of the 8 sample formats at 1/2/8/12 channels, including native's vectorised packed loops;
  - 364 chain and time-selection runs;
  - 72 WAV/raw files from WAV/raw input, including 6-channel WAV;
  - native-status checks for 28 refusals.

Run the probe with `clang -O2 -I/opt/homebrew/include tools/libm-probe/modulation-sin.c -L/opt/homebrew/lib -lmpfr -lgmp && ./a.out`. Rerunning it on another macOS release re-validates the bound.
