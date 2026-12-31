# Delay-modulation audio filters: chorus, flanger

`chorus` and `flanger` are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`): `libavfilter/af_chorus.c`, `af_flanger.c` and the shared `generate_wave_table.c`. The modules are `packages/avfilter/src/audio/chorus.ts` and `flanger.ts`. They reuse the option scan and the `ff_generate_wave_table` port in `modulation.ts` (see [modulation](modulation.md)) and the reference host's `sin()` in `darwin-libm.ts` (see [darwin-libm](darwin-libm.md)). There is one registry line per filter. Provenance is in `packages/avfilter/NOTICE-CHORUS` and `NOTICE-FLANGER`. The GitHub issue is #86.

## Options

| Filter | Shorthand order and defaults | Ranges |
|---|---|---|
| `chorus` | `in_gain=0.4`, `out_gain=0.4`, `delays`, `decays`, `speeds`, `depths` (no defaults) | gains [0, 1] (AV_OPT_TYPE_FLOAT); the lists are strings |
| `flanger` | `delay=0`, `depth=2`, `regen=0`, `width=71`, `speed=0.5`, `shape=sinusoidal`, `phase=25`, `interp=linear` | delay [0, 30] ms, depth [0, 10] ms, regen [-95, 95] %, width [0, 100] %, speed [0.1, 10] Hz, shape 0..1, phase [0, 100] %, interp 0..1 |

- The option scan is the shared `scanTrimOptions` (`ff_filter_opt_parse`): positional values first, in AVOption order, and a later key wins.
- Doubles and floats go through the av_expr evaluator with `default`, `max` and `min`, so `in_gain=max/2` and `speed=1k/100` work. The range is checked on the double. chorus then stores its gains as float32.
- flanger `shape` accepts `triangular`/`t`, `sinusoidal`/`s` or a decimal literal; `interp` accepts `linear`, `quadratic` or a decimal literal.
- chorus lists follow `init()`: `count_items` splits on `|`, `av_strtok` skips empty fields, and `sscanf("%f")` reads each token straight to float32. Only plain decimals with an optional sign are implemented. Exponents, hexadecimal, `inf`/`nan`, trailing text such as `5ms`, inner spaces and literals exactly halfway between two floats (where `fround(Number(text))` can differ from a direct decimal-to-float rounding) are refused, though native accepts them.
- chorus fails like native when a list is missing (`Both delays & decays & speeds & depths must be set.`), when the delay count differs from all three other counts (`Number of delays & decays & speeds & depths given must be same.`), and when no voice is left (`At least one delay & decay & speed & depth must be set.`). The messages carry a `chorus: ` prefix.
- Neither filter has a timeline flag, so `enable=` fails as in native: `Timeline ('enable' option) is not supported with filter <name>`. The generic options `threads`, `thread_type` and `extra_hw_frames` and quoted or escaped option text are refused.

## Arithmetic

Everything is transcribed from the pinned darwin-arm64 objects (`.build/reference/libavfilter/af_chorus.o`, `af_flanger.o`, `generate_wave_table.o`, Apple clang `-O3`, `-ffp-contract=on`), not only from the C source.

- **chorus `config_output`**: the rate is converted to float (`scvtf s`), and per voice:
  - `length = (int)(rate_f / speed)` in float32;
  - `samples = (int)((double)((delay + depth) * rate_f) / 1000.0)`, with the sum and product in float32;
  - `depth_samples = trunc((double)(depth * rate_f) / 1000.0)`;
  - the table is `ff_generate_wave_table(WAVE_SIN, S32, length, 0, depth_samples, 0)`, so `phase_offset` is 0 and each entry is `(int32)(fma((sin + 1) * 0.5, depth_samples, 0) + 0.5)`;
  - `max_samples` is the largest `samples` (starting from 0). The input-gain warning is only logged natively and is not reproduced.
- **chorus `filter_frame`**: channel by channel, `out = in * in_gain` (float32), then per voice `out = fmaf(chorusbuf[MOD(max_samples + counter - table[phase], max_samples)], decay, out)`, a fused `fmadd s` in the object code, and `phase = MOD(phase + 1, length)`; finally `out *= out_gain`, `chorusbuf[counter] = in` and `counter = MOD(counter + 1, max_samples)`. Counters and phases are per channel and carry across frames. The delay buffer starts at silence (`av_samples_alloc` sets it).
- **chorus tail**: after the last input frame, `request_frame` feeds `max_samples` samples of silence through `filter_frame` in frames of at most 2048 samples, with pts continuing from the last frame. A configured empty input emits only this tail.
- **flanger `init` / `config_input`**:
  - `feedback_gain = regen / 100`, `delay_gain = width / 100`, `channel_phase = phase / 100`, `delay_min = delay / 1000`, `delay_depth = depth / 1000`; `in_gain = 1 / (1 + delay_gain)` and `delay_gain = (1 - |feedback_gain|) * (delay_gain / (1 + delay_gain))`.
  - `max_samples = (int)fma(delay_min + delay_depth, rate, 2.5)` and `lfo_length = (int)(rate / speed)`.
  - The LFO is `ff_generate_wave_table(shape, FLT, lfo_length, rint(delay_min * rate), max_samples - 2, 3π/2)`: the double `fma(d, max - min, min)` stored as float. `rint` rounds half to even.
- **flanger `filter_frame`**, per sample: `delay_buf_pos = (pos + max_samples - 1) % max_samples`; then per channel:
  - `channel_phase = (int)fma((double)(chan * lfo_length), channel_phase, 0.5)`, `delay = lfo[(lfo_pos + channel_phase) % lfo_length]`, `int_delay = (int)delay` from the float and `frac = modf((double)delay)`;
  - `buf[pos] = fma(delay_last, feedback_gain, in)`;
  - linear: `delayed = fma(d1 - d0, frac, d0)`;
  - quadratic: with `d1 -= d0` and `d2 -= d0`, the object code computes `-a = fma(d2, -0.5, d1)`, `-b = fma(d1, -2, d2 * 0.5)`, then `fnmadd` gives `fma(a, frac, b)` with one rounding, and `delayed = fma(that, frac, d0)`;
  - `delay_last = delayed` and `out = fma(in, in_gain, delayed * delay_gain)`.
  - `lfo_pos` advances once per sample. The delay buffer and `delay_last` start at zero.

## libm

Both tables call the platform `sin()`. Unlike tremolo/vibrato/aphaser, which evaluate every result within the libm error bound (see [modulation](modulation.md)), chorus and flanger use `darwinSin`, the reference host's libsystem_m `sin()` reproduced operation for operation (see [darwin-libm](darwin-libm.md)). The candidate model is not enough here. flanger's default sweep starts at 0 samples, so its first LFO entries are about 1e-7. There, one ulp of `sin` near -1 moves the stored float by about one float ulp, and native's `frac_delay` feeds that into every double output. With the candidate model, the default flanger at 44100 Hz would have ambiguous entries in every output format. With `darwinSin` every table is exact, so neither filter refuses on libm grounds.

`darwinSin` covers |x| below 2^19 + 0.6, which includes every wave-table argument (`((p/n) + (p/n)) * M_PI` < 2π). It matches the host bit for bit on the 2,200 recorded values in `tests/fixtures/darwin-libm/sin.json`, on every argument of the tested table sizes, and on 20 million random arguments compared while it was written. `tools/libm-probe/darwin-sin.c` records host values.

## Formats, paths and capabilities

- `formats()`: chorus is `['fltp']` and flanger is `['dblp']` (FILTER_SINGLE_SAMPLEFMT). Every input format negotiates to them, and the chain's shared conversions handle input and output. Both lists are in `tests/differential/audio-format-negotiation.test.ts`.
- Paths:
  - the PCM CLI path, with raw and WAV input, framecrc, framemd5, WAV (pcm_s16le/pcm_f32le) and raw output, and input and output `-ss`/`-t`/`-to`/`-frames:a`, including selections inside the chorus tail;
  - chains with volume, aformat, asetnsamples, anull, apad and each other;
  - the direct `compileAudioFilterChain(...).process()` stream, including a configured empty input.
  - `-filter_complex` audio graphs are not implemented by the frontend for any audio filter, and FLAC input is refused before decoding (`flacInput` is false).
- Capabilities: chorus is a stream step with generated output (`count()` adds `max_samples` in 2048-sample trailing packets), and flanger a stream step without. Both set `allocatesFrames`. There is no rate conversion, because the native lists block it. `reserve()` declares one frame plus exact state: chorus holds `max_samples` floats per channel, the int32 tables and the phases; flanger holds the float LFO, `delay_last` and `max_samples` doubles per channel. State larger than one frame allocation is refused before output.
- Tables are computed once per step and sample rate. Chorus tables have `rate / speed` entries (176,400 for speed 0.25 at 44100 Hz), and the flanger LFO up to `rate / 0.1`.

## Refused forms

All of these are refused before output opens:

- chorus list counts that differ but not from all three others (native accepts and reads past the shorter arrays), negative delays or depths (native can read outside its delay buffer), and speeds that are not positive (native fails to allocate). A speed so high that the table is empty (`rate / speed < 1`) is refused, because native reads it out of bounds. So is a table above 2^26 entries.
- chorus `max_samples` of 0 (delays and depths shorter than one sample): native fails with EINVAL in `av_samples_alloc`.
- flanger LFOs of 0 entries (rates below `10 × speed`) and channel counts where `channels × lfo_length` overflows int.
- `sscanf` forms beyond plain decimals, expressions in integer options, quoting, generic options and `enable=`.
- Automatic sample-rate conversion around the filters, and FLAC input.

Not compared: chorus's saturation warning, and the linux/x64 reference (glibc libm, no contraction). The linux/x64 reference would need its own `sin` and kernels, so the byte comparisons are gated to darwin-arm64.

## Evidence

- `tests/unit/chorus-flanger.test.ts` covers:
  - parsing (defaults, shorthand, names, float32 lists, constants, expressions) and refusals with exact messages;
  - `darwinSin` against the recorded host values, where V8's `Math.sin` (1,400 entries) and the correctly rounded value (1,280 entries) differ from the host;
  - chorus and flanger plans against an independent restatement of `config_output`/`config_input` and `generate_wave_table.c` with an exact BigInt fma;
  - the C loops restated with exact fma/fmaf, across odd frame splits and 1/2/3 (chorus) or 1/2/5 (flanger) channels, including the chorus tail frames and their pts;
  - negotiation, capabilities, counts, reservations, budgets, unstable input, cancellation and empty input.
- `tests/differential/chorus-flanger.test.ts` runs on darwin-arm64 only. It compares byte for byte with `.build/reference/ffmpeg` at test time, using `-cpuflags 0`:
  - 1,188 framecrc runs: 9 configurations into s16/f32/f64 output over s16/f32/f64 input at 1/2/6 channels and 8000/22050/44100/48000 Hz, plus u8 and s32 input at 1/2 channels and 8000/44100 Hz;
  - 40 runs on 30,000-sample inputs, checking that the chorus tail holds `max_samples` samples after the last input frame;
  - 304 option and edge-case runs (list parsing, gains 0 and 1, four voices, zero depth, range ends of every flanger option, both shapes and interpolations) at 8000 to 96000 Hz into s16/f32/f64/s32;
  - 520 chain and time-selection runs, including selections inside the chorus tail;
  - 38 empty-input runs;
  - 144 WAV (pcm_s16le/pcm_f32le), raw and framemd5 files from WAV and raw input, including 6-channel input;
  - native-status checks for 27 refusals (19 that native also fails, 8 that native accepts), and the buffer-budget refusals.
