# anlmdn

`anlmdn` (FFmpeg `libavfilter/af_anlmdn.c`, pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) is the Non-Local Means broadband denoiser. For each sample it compares the `2K+1`-sample patch around it with the patches at every offset within `±S`. It then averages the candidates with weights `exp(-distance)` from a lookup table. The filter is one descriptor in `packages/avfilter/src/audio/anlmdn.ts` with one registry line. Provenance is in `packages/avfilter/NOTICE-ANLMDN`.

## Syntax

| Option | Alias | Type | Default | Range |
|---|---|---|---|---|
| `strength` | `s` | float | 0.00001 | 0.00001 - 10000 |
| `patch` | `p` | duration | 2 ms | 1 ms - 100 ms |
| `research` | `r` | duration | 6 ms | 2 ms - 300 ms |
| `output` | `o` | int: `i` (input), `o` (denoised), `n` (noise) | `o` | 0 - 2 |
| `smooth` | `m` | float | 11 | 1 - 1000 |

The values go through the shared AVOption setters (`parseAudioSourceOptions`):
- The positional order is strength, patch, research, output, smooth.
- Numbers are `av_expr` expressions.
- Durations use `av_parse_time` syntax (`0.004`, `4ms`, `4000us`) and are range-checked in microseconds.
- The float options are range-checked as doubles and stored as binary32, as `write_number` does.
- Native's error text is kept.

Refused before any output is opened:

| Input | Message | Native |
|---|---|---|
| `enable=…` | `anlmdn timeline enable is not implemented` | accepts |
| `threads=…` and the other AVFilterContext options | `anlmdn option threads is not implemented` | accepts |
| quoted or escaped values | `Quoted or escaped anlmdn options are not implemented` | accepts |
| out-of-range values, unknown options, bad durations | native's messages | rejects |
| `-ar` after the filter | `anlmdn with sample rate conversion is not implemented` | accepts |
| FLAC input | the chain's FLAC evidence refusal | accepts |

Natively every option is a runtime parameter: `process_command` re-runs `config_filter`. The audio chain has no runtime command interface (`sendcmd`/`asendcmd` are not filters here), so the options stay constant.

## Geometry and frames

`config_filter` derives the geometry, with `av_rescale` rounding to nearest and halves away from zero:
- `K = av_rescale(patch, rate, 1000000)`;
- `S = av_rescale(research, rate, 1000000)`;
- `H = 2K + 1`;
- `N = H + 2(K + S)`.

`activate()` consumes `H`-sample frames, the remainder at EOF. Each frame shifts the per-channel `N`-sample window by `H` and appends the frame, zero padded to `H`. It then filters the `H` centre samples and keeps the input frame's timestamp. The output therefore lags the input by `K + S` samples, and nothing is flushed: the count is unchanged and the last `K + S` input samples never come out. `count()` regroups packets into `H` samples, and `packetSpan(step, rate)` gives that span to the PCM framing.

**Native's last partial frame.** `filter_channel` writes `H` output samples even when the last frame is shorter. This overruns that frame's buffer: `ff_inlink_consume_samples` allocates the remainder exactly. When the input frame is writable, `filter_frame` uses it as the output (`out = in`), so the channels share one allocation. Channel 0 then writes `H` samples into a plane that holds only `nb_samples`. That overrun lands in channel 1's input plane before channel 1 copies its input into its window (`memcpy` at line 219). On multichannel input the reference's last frame is therefore corrupted from channel 1 onward, and the port's last frame is certain to differ from Native there. One review run was repeatable: 44100 Hz stereo s16 with `40H + 37` samples gave the same last-frame md5 three times. Past the end of the allocation, the overrun depends on the heap layout. Across runs we also saw empty output, `Format change is not supported` from the next filter, encoder errors and differing hashes.

The port emits the defined values for the samples that frame holds. These are the values the reference produces whenever it survives. The byte comparisons use inputs that are whole multiples of `H`, and chains whose steps keep that property (for example `asetnsamples=n=333:p=0` rather than the padding default).

## Arithmetic

`ff_anlmdn_init` installs assembly only on x86, so the reference runs `compute_distance_ssd_c` and `compute_cache_c`. `af_anlmdn.o` (Apple clang -O3, `-ffp-contract=on`):
- **No contraction in the distances.** `sqrdiff` is its own inline function, so the patch distance is a sum of binary32 products added in order. The vectoriser keeps the order.
- **Cache update.** `cache[v] + (sqrdiff(f[i+K], f[j+K]) - sqrdiff(f[i-K-1], f[j-K-1]))`.
- **Weighted average.** A negative cached distance is clamped to 0 and stored. `w = distance * sw` with `sw = (65536/(4K+2)) / sqrtf(strength)`, and the candidate is skipped when `w >= fminf(smooth, 2^20/scale)`. The index is `fcvtzu(w * scale)`, which truncates and maps NaN to 0. `P = fma(weight, f[...], P)` is the one fused multiply-add, and `Q += weight`.
- **Outputs.** `P/Q`, the input sample, or `f[i] - P/Q`, all in binary32.

The weight table holds `expf(-i / scale)` for `i < 2^20`, where `scale = (1/smooth) * 2^20`. libsystem_m `expf` is not correctly rounded: it differs from the correctly rounded result on about 0.1% of the arguments in `[-1000, 0]`. The table therefore uses `darwinExpf` (`packages/avfilter/src/showspectrum-libm.ts`). During development it matched the reference host's `expf` on every 13th binary32 in `[-1000, 0]`, 88 million arguments. The unit test pins the table digest for four `smooth` values.

## Negotiation and memory

- `formats()` is `['fltp']` (`FILTER_SINGLE_SAMPLEFMT`), the same list as `chorus`, which the negotiation test covers. anlmdn itself is not a stand-in there: that test runs Native on 32- to 256-sample inputs next to padding neighbours, where anlmdn's last frame would be partial.
- `reserve()`: one output frame, the window and cache per channel, and the 4 MiB weight table.

## Evidence

`tests/unit/anlmdn.test.ts` (5 tests):
- syntax, durations, constants, binary32 storage and refusals;
- geometry including `av_rescale` rounding, packet spans and counts;
- the weight table against four digests of the reference host's `expf` table, and against `exp` within one ulp;
- output against an independent restatement, bit for bit, in seven cases covering every output mode, strength/smooth extremes, the smallest patch and research, and odd frame splits. The restatement is a flat stream with `N - H` leading zeros and explicit C cache loops;
- the `K + S` input-mode delay;
- refusals of unstable formats, budgets, other working formats and cancellation.

`tests/differential/anlmdn.test.ts` runs `.build/reference/ffmpeg` (`-cpuflags 0`) at test time and compares bytes exactly:
- **60 grid comparisons.** Ten option sets (defaults, the three modes, strength 0.5/1/10000, smooth 1/3/7.3/20.5/1000, patches of 1, 1.5, 3 and 4 ms, positional and duration forms) × s16/f32/f64 raw input (stereo 44.1 kHz, mono 48 kHz, stereo 22.05 kHz) × s16 framecrc / f32 framemd5.
- **23 comparisons.** WAV input into s16/f32/f64, seven chains, WAV/AIFF/raw files, and one-frame, two-frame and empty inputs.
- **11 refusals.** Each asserts native's exit status, and none writes output.

The byte tests are gated to darwin-arm64.

## Unsupported

- Timeline `enable`, runtime commands and the AVFilterContext options.
- FLAC input and automatic sample-rate conversion after the filter.
- Byte parity for inputs whose last frame is partial is not claimed, because native's output is undefined there (on multichannel input it always differs: see "Native's last partial frame" above).
- Byte parity on other reference platforms (another libm `expf`, x86 assembly) is not claimed.
