# speechnorm

`speechnorm` (FFmpeg `libavfilter/af_speechnorm.c`, pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8`) is the Speech Normalizer: it splits each channel into half-wave periods, gives each period an expansion or compression gain that rises by `raise` or falls by `fall`, and applies it per period (independently per channel, or linked across channels with a linear gain ramp). It is one descriptor, `packages/avfilter/src/audio/speechnorm.ts`, registered by one line in `packages/avfilter/src/audio/registry.ts`, sharing `normalizer-options.ts` and `normalizer-math.ts` with [dynaudnorm](dynaudnorm.md). Provenance is in `packages/avfilter/NOTICE-SPEECHNORM`.

## Syntax

| Option | Alias | Type | Default | Range |
|---|---|---|---|---|
| `peak` | `p` | double | 0.95 | 0 - 1 |
| `expansion` | `e` | double | 2 | 1 - 50 |
| `compression` | `c` | double | 2 | 1 - 50 |
| `threshold` | `t` | double | 0 | 0 - 1 |
| `raise` | `r` | double | 0.001 | 0 - 1 |
| `fall` | `f` | double | 0.001 | 0 - 1 |
| `channels` | `h` | string | `all` | |
| `invert` | `i` | bool | 0 | |
| `link` | `l` | bool | 0 | |
| `rms` | `m` | double | 0 | 0 - 1 |

Positional values, numbers, booleans and `channels` follow the same rules as [dynaudnorm](dynaudnorm.md#syntax). Refused before any output is opened:

| Input | Message | Native |
|---|---|---|
| `enable=…` (timeline) | `speechnorm timeline enable is not implemented` | accepts |
| an expression, exponent, hex or SI value | `Unsupported speechnorm <key> value: <text>` | accepts |
| a `channels` mask, `<n>c`, `USR<n>`, `name@label` | `Unsupported speechnorm channels value: <text>` | accepts |
| an out-of-range number | `speechnorm <key> <text> is out of range [<min> - <max>]` | rejects |
| an unknown option, a positional value after a key or beyond the tenth | `Unsupported speechnorm option: <key>` | rejects |
| a step before it that is not stateless (`asetnsamples`, `apad`, `adelay`, `dynaudnorm`, another `speechnorm`, …) | `speechnorm after the <name> filter is not implemented` | accepts |
| `-ar` after the filter | `speechnorm with sample rate conversion is not implemented` | accepts |
| FLAC input | `FLAC input to speechnorm requires additional Native evidence` | accepts |

Runtime commands (`process_command`, `sendcmd`/`asendcmd`) have no interface in the audio chain.

## Periods, frames and scheduling

The analysis (`ANALYZE_CHANNEL`) closes a period at a sign change when its peak is at least `1/32768`, and at a frame's first sample once it is longer than `rate/10` samples; a period closed for length keeps its peak and sum of squares. Both rules depend on the input frame boundaries, and so does the linked mode's one-period look-ahead (`min_gain` stops at the open period), because a frame is filtered as soon as `available_samples` (which, as in C, counts the periods after `pi_start` but not `pi_start` itself) covers it. The step therefore declares `nativeFrames`:

- the PCM CLI reads WAV/raw input in Native packets (`pcmPacketSpan`, 2048 samples at 44.1 kHz), and only stateless steps may precede the filter;
- `stream()` follows the reference's push scheduling: each input frame is analysed on arrival, then every queued frame whose periods are available is filtered in place in its negotiated format and emitted; at EOF the rest is emitted, using the open period;
- output frames are the input frames (same sizes and timestamps), so counts and packets are unchanged.

At EOF the C loops read past `pi_end`: `get_pi_samples`/`next_pi` see the calloc'd zero item, and the linked mode's `min_gain` walks the remaining zero items of the 882000-entry ring and wraps to item 0. Both are reproduced (the zero walk stops at its fixed point, which does not change the result). The linked mode refuses a ring that would wrap (`speechnorm link mode beyond 881999 periods per channel is not implemented`), because the walk would then read items of an earlier lap.

## Arithmetic

`fltp` keeps the running peak and sum of squares in float (`new_rms_sum += x*x` contracted to `fmaf`), `dblp` in double (`fma`); stored periods hold the value in double. `next_gain`, `min_gain` and the `FFMIN`/`FFMAX` macros (`a > b ? b : a`) are in double. The independent mode multiplies by the period gain in the sample type; the linked mode interpolates `lerp(prev_gain, gain, (i-n)/min_size)` with the contracted `min + (max-min)*mix` (`fmaf`/`fma`), float gains rounded where C assigns to `ptype`. Non-finite input samples are refused (`Non-finite speechnorm input is not yet supported`).

## Negotiation, constraints, memory

- `formats()` is `['fltp','dblp']`: double input keeps `dblp`, every other input format negotiates `fltp` (native merge model, checked by `tests/differential/audio-format-negotiation.test.ts`).
- The constraint accepts the same layout names as dynaudnorm; `<n> channels` (unspecified order) bypasses every channel, as on the reference.
- `reserve()`: three frames plus two buffers of `rate/10 + 1` samples. Frames wait until their periods close, at a loud sign change or at the first frame start past `rate/10` samples, so the queue holds about one such period plus the frames being analysed and emitted. Period records are kept only from `pi_start` on (plus item 0 for the EOF walk).

## Evidence

`tests/unit/speechnorm.test.ts` (4 tests): syntax and every refusal message; negotiation for ten input formats, `nativeFrames`, planning, the refusal of earlier frame-changing steps and of FLAC input; output against an independent restatement of the C file (a calloc'd sparse ring, the three templates and the push scheduling, including the EOF ring walk) for seven option sets × fltp/dblp × 1-2 channels × four frame splits, bit for bit, with bypassed channels in both modes; ownership, packed input, unstable formats, non-finite samples and cancellation.

`tests/differential/speechnorm.test.ts` runs `.build/reference/ffmpeg` (FFmpeg 9.0.2, darwin-arm64, `-cpuflags 0`) at test time and compares output bytes exactly:

- 204 framecrc comparisons: 17 option sets (defaults, the scoped `e=6.25:r=0.00001:l=1`, linked and independent modes, inversion, thresholds, RMS, raise/fall, peak 0, expansion 1, channel selections, named and positional forms, fltp through `aformat`, a preceding `volume`) × s16/f32/f64 raw input (stereo 44.1 kHz, mono 48 kHz and 5.1 16 kHz with digital silence and sub-`MIN_PEAK` stretches, stereo 8 kHz) × s16/f32/f64 output;
- 72 comparisons on WAV input (s16, f32, 5.1 WAVEFORMATEXTENSIBLE), six chains under six output selections, input `-ss`/`-t`, and 1-, 700-, 9000-sample and empty inputs;
- 10 file comparisons: WAV (s16, f32), AIFF and raw output from WAV and raw input;
- 12 refusals, each with native's exit status asserted, none writing output.

The byte-comparison tests are skipped with a reason off darwin-arm64.

## Unsupported

- Timeline `enable`; runtime commands; option values other than plain decimals and boolean words; `channels` forms other than names.
- Any step before the filter that is not stateless; FLAC input; automatic sample-rate conversion after the filter.
- Non-finite input samples; a linked-mode period ring that would wrap.
- Byte parity against references without FMA contraction (for example linux/x64) is not claimed.

## Test contracts

| Id | File | Test | Scope |
|---|---|---|---|
| `filter.speechnorm.unit.syntax` | `tests/unit/speechnorm.test.ts` | `parses every option, alias and positional form with native ranges, and refuses the rest with exact messages` | syntax |
| `filter.speechnorm.unit.negotiation` | `tests/unit/speechnorm.test.ts` | `negotiates fltp or dblp like native, requires Native frames and refuses earlier frame-changing steps` | negotiation, chain rules |
| `filter.speechnorm.unit.restatement` | `tests/unit/speechnorm.test.ts` | `matches the independent restatement bit for bit in both precisions and modes, including the EOF ring walk of the linked mode` | arithmetic, scheduling |
| `filter.speechnorm.differential.grid` | `tests/differential/speechnorm.test.ts` | `matches native framecrc bytes for every option path on s16, f32 and f64 input, mono, stereo and 5.1, into s16/f32/f64` | darwin-arm64 native, byte-exact |
| `filter.speechnorm.differential.chains` | `tests/differential/speechnorm.test.ts` | `matches native on WAV input (s16, f32, 5.1 with a WAVEFORMATEXTENSIBLE mask), short and empty inputs, chains and time selection` | darwin-arm64 native, byte-exact |
| `filter.speechnorm.differential.files` | `tests/differential/speechnorm.test.ts` | `writes native-identical WAV, AIFF and raw files` | darwin-arm64 native, byte-exact |
| `filter.speechnorm.differential.refusals` | `tests/differential/speechnorm.test.ts` | `refuses unimplemented and invalid forms before any output is opened, recording native status` | refusals before output |
