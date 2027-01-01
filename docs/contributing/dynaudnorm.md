# dynaudnorm

`dynaudnorm` (FFmpeg `libavfilter/af_dynaudnorm.c`, pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) is the Dynamic Audio Normalizer: per-frame peak/RMS gains, a minimum filter and a Gaussian smoothing window over `gausssize` frames, then a linear gain fade across each frame. It is one descriptor, `packages/avfilter/src/audio/dynaudnorm.ts`, registered by one line in `packages/avfilter/src/audio/registry.ts`. It shares `normalizer-options.ts` (option strings, channel selection) and `normalizer-math.ts` (reference libm and FMA arithmetic) with [speechnorm](speechnorm.md). Provenance is in `packages/avfilter/NOTICE-DYNAUDNORM`.

## Syntax

Every AVOption of the pinned source, with its upstream default, range and short alias:

| Option | Alias | Type | Default | Range |
|---|---|---|---|---|
| `framelen` | `f` | int (ms) | 500 | 10 - 8000 |
| `gausssize` | `g` | int | 31 | 3 - 301 (an even value is made odd, as `init()` does) |
| `peak` | `p` | double | 0.95 | 0 - 1 |
| `maxgain` | `m` | double | 10 | 1 - 100 |
| `targetrms` | `r` | double | 0 | 0 - 1 |
| `coupling` | `n` | bool | 1 | |
| `correctdc` | `c` | bool | 0 | |
| `altboundary` | `b` | bool | 0 | |
| `compress` | `s` | double | 0 | 0 - 30 |
| `threshold` | `t` | double | 0 | 0 - 1 |
| `channels` | `h` | string | `all` | |
| `overlap` | `o` | double | 0 | 0 - 1 |
| `curve` | `v` | string (expression) | none | refused |

Positional values follow `ff_filter_opt_parse`: one position per option field in table order, until the first `key=value`; a later key wins. Numbers are plain decimals (`2`, `0.5`, `.5`, `-0`); an int option takes `llrint` of the range-checked double (`f=10.5` is 10). Booleans accept `0`/`1` and `true|y|yes|enable|enabled|on` / `false|n|no|disable|disabled|off`. `channels` accepts `all`, a `channel_layout_map` name (`stereo`, `5.1`, …) or `+`-joined standard channel names (`FL+FR+LFE`); only membership matters.

Refused before any output is opened (`AudioFilterError`, `unsupported-filter` on the CLI):

| Input | Message | Native |
|---|---|---|
| `curve=…` / `v=…` | `dynaudnorm curve expressions are not implemented` | accepts (av_expr) |
| `expr=…` (not an option of 9.0.2) | `Unsupported dynaudnorm option: expr` | rejects (Option not found) |
| `enable=…` (timeline) | `dynaudnorm timeline enable is not implemented` | accepts |
| an expression, exponent, hex or SI value | `Unsupported dynaudnorm <key> value: <text>` | accepts |
| a `channels` mask, `<n>c`, `USR<n>`, `name@label`, `|`-separated list | `Unsupported dynaudnorm channels value: <text>` | accepts (an unparsable string silently bypasses every channel) |
| an out-of-range number | `dynaudnorm <key> <text> is out of range [<min> - <max>]` | rejects |
| an unknown option, a positional value after a key or beyond the thirteenth | `Unsupported dynaudnorm option: <key>` | rejects |
| `-ar` after the filter | `dynaudnorm with sample rate conversion is not implemented` | accepts |
| FLAC input | `FLAC input to dynaudnorm requires additional Native evidence` | accepts |

Runtime commands (`process_command`, `sendcmd`/`asendcmd`) have no interface in the audio chain, so the options stay constant.

## Frames, latency and flush

`frame_len = lrint(rate * framelen/1000)` rounded up to even, and `sample_advance = max(1, lrint(frame_len * (1 - overlap)))`. The input is regrouped into `sample_advance`-sample frames (`ff_inlink_consume_samples`, the last one partial) and every output frame has that size and the timestamp of its input frame. The gain history holds `gausssize/2` boundary values, so a frame is emitted once `gausssize` frames are queued and a smoothed gain exists (`gausssize - 1` frames of latency). At EOF `flush()` completes one smoothed gain per channel from `gain_history_original[0]`, and `flush_buffer()` pushes a synthetic `sample_advance` frame (peak, `min(peak, targetrms)` or `DBL_EPSILON`, alternating around the DC value with `correctdc`) through `filter_frame` until the queue is empty; the total sample count is unchanged. With `overlap` the analysis runs over the `2*frame_len` window of `ff_get_audio_buffer`, of which only the first `frame_len` samples are ever written (the rest stay zero, as on the reference).

## Arithmetic

Every double operation follows the C order. The reference build (darwin-arm64, Apple clang -O3, default `-ffp-contract=on`) contracts each `a*b + c` written inside one C expression to `fmadd`, which `normalizer-math.ts` models with an exact single-rounding `fma`:

- `fade()`: `f0 = fma(-1/len, pos+1, 1)` and `fma(f0, prev, (1-f0)*next)`;
- `update_value()`: `fma(a, new, (1-a)*old)` with the constant-folded `1-a`;
- `perform_dc_correction`: `avg = fma(x, 1/n, avg)`;
- `gaussian_filter`: the loop vectoriser handles the first `size & ~7` terms with separate multiplies and in-order adds, and only the scalar remainder contracts `tsum += tq*w` and `result += tq*w*q` (checked in `af_dynaudnorm.o`);
- `pow_2()` is a separate function, so the RMS and variance sums are not contracted.

`erf` and `exp` are the reference platform's `libsystem_m` functions: `referenceErf` is Cody's CALERF in the three ranges split at 0.46875 and 4 (the coefficients and operation order of the library, with no contraction), and `referenceExp` is the library's 128-entry table method including its subnormal tail. A C transcription of both matched the library on 2·10^7 random arguments each, and the TypeScript functions, `fma` and `fmaf` matched the library's `exp`, `erf`, `fma` and `fmaf` on 2·10^6 random arguments each (a one-off probe; the unit tests pin branch values). `lrint`/`llrint` are inlined as `frintx + fcvtzs` (round half even, saturating), which `setup_compress_thresh` relies on for `llrint(x * 2^63)`.

Non-finite input samples are refused (`Non-finite dynaudnorm input is not yet supported`). Output frames are new `dblp` allocations; caller frames are never modified.

## Negotiation, constraints, memory

- `formats()` is `['dblp']`; every input format negotiates to `dblp`.
- The constraint accepts the layouts the PCM paths produce (`mono`, `stereo`, `unspecified` = the guessed default layout, `<n> channels` = an unspecified-order layout, whose channels are all bypassed as on the reference, and masked names such as `2 channels (FL+FC)` or `3.0(back)`).
- `count()` keeps the sample count and regroups packets into `sample_advance` samples; `packetSpan(step, rate)` gives the same span to `outputPacketSamples(inputSpan, inputRate)` for the PCM framing, so output `-ss`/`-t`/`-to`/`-frames` select on the filtered frames.
- `reserve()`: one output frame, `gausssize + 1` queued `sample_advance` buffers, the `2*frame_len` window, and four 302-entry gain histories per channel. The default (500 ms, 31 frames) needs about 11 MB of state for stereo 44.1 kHz, so small budgets fail with `resource-budget` before the output opens.

## Evidence

`tests/unit/dynaudnorm.test.ts` (5 tests): syntax, aliases, positional order, key precedence and every refusal message; negotiation, capabilities, frame sizes, packet planning, reservations, layout constraint and the FLAC refusal; the Gaussian weights; output against an independent restatement of the C file (C-style cqueues with memmove, the activate/filter_frame/flush loop) for eight option sets × 1-2 channels × four input splits, bit for bit, with input ownership, output frame sizes and timestamps; packed input, empty input, unstable formats, non-finite samples, budgets and cancellation. `tests/unit/normalizer-math.test.ts` (3 tests) pins `referenceExp`/`referenceErf` to bit patterns printed by the reference library on every branch and checks `fma`/`fmaf` against the exact BigInt implementation.

`tests/differential/dynaudnorm.test.ts` runs `.build/reference/ffmpeg` (FFmpeg 9.0.2, darwin-arm64, `-cpuflags 0`) at test time and compares output bytes exactly:

- 216 framecrc comparisons: 24 option sets (every option, both scoped commands `f=100:g=15` and the defaults, `g=3/16/301`, `f=10`, overlap 0.25/0.5/0.9, compression coupled and not, DC correction, both boundary modes, thresholds, target RMS, peak 0, channel selections, named and positional forms) × s16/f32/f64 raw input (stereo 44.1 kHz, mono 48 kHz with digital silence, 5.1 22.05 kHz) × s16/f32/f64 output;
- 87 comparisons on WAV input (s16, f32 and a 5.1 WAVEFORMATEXTENSIBLE file), nine chains (`volume`, `aformat`, `asetnsamples`, `apad`, `adelay`, two normalizers) under six output selections, three input selections, and 1-, 700-, 9000-sample and empty inputs;
- 10 file comparisons: WAV (s16, f32), AIFF and raw output from WAV and raw input;
- 15 refusals, each with native's exit status asserted, none writing output.

The byte-comparison tests are skipped with a reason off darwin-arm64: erf/exp results and the contraction sites are those of the pinned reference build.

## Unsupported

- `curve` expressions; timeline `enable`; runtime commands.
- Option values other than plain decimals and the boolean words above; `channels` forms other than names.
- Non-finite input samples; FLAC input; automatic sample-rate conversion after the filter.
- Byte parity against references with another libm or without FMA contraction (for example linux/x64 glibc) is not claimed.

## Test contracts

| Id | File | Test | Scope |
|---|---|---|---|
| `filter.dynaudnorm.unit.syntax` | `tests/unit/dynaudnorm.test.ts` | `parses every option, alias and positional form with native ranges, and refuses the rest with exact messages` | syntax |
| `filter.dynaudnorm.unit.planning` | `tests/unit/dynaudnorm.test.ts` | `negotiates pinned dblp, plans sample_advance packets and reserves the frame queue, window and gain histories` | negotiation, packets, memory |
| `filter.dynaudnorm.unit.restatement` | `tests/unit/dynaudnorm.test.ts` | `matches the independent restatement bit for bit for every option path, and is invariant to input frame splits` | arithmetic, queue, flush |
| `filter.dynaudnorm.differential.grid` | `tests/differential/dynaudnorm.test.ts` | `matches native framecrc bytes for every option path on s16, f32 and f64 input, mono, stereo and 5.1, into s16/f32/f64` | darwin-arm64 native, byte-exact |
| `filter.dynaudnorm.differential.chains` | `tests/differential/dynaudnorm.test.ts` | `matches native on WAV input (s16, f32, 5.1 with a WAVEFORMATEXTENSIBLE mask), short and empty inputs, chains and output time selection` | darwin-arm64 native, byte-exact |
| `filter.dynaudnorm.differential.files` | `tests/differential/dynaudnorm.test.ts` | `writes native-identical WAV, AIFF and raw files` | darwin-arm64 native, byte-exact |
| `filter.dynaudnorm.differential.refusals` | `tests/differential/dynaudnorm.test.ts` | `refuses unimplemented and invalid forms before any output is opened, recording native status` | refusals before output |
