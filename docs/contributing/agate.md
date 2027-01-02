# agate audio gate

The bounded linear audio chain accepts `agate` and `agate=<options>`, adapted from the `agate` path of `libavfilter/af_agate.c` at the pinned commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8` (provenance in `packages/avfilter/NOTICE-AGATE`). The descriptor is `packages/avfilter/src/audio/agate.ts`. The kernel and option parser it shares with [acompressor](acompressor.md) are in `packages/avfilter/src/audio/dynamics.ts`, and `log`/`exp` are [darwin-libm](darwin-libm.md). It runs on the same paths as acompressor: PCM CLI outputs, framecrc and `AudioFilterChain.process`. FLAC input is refused before decoding.

```sh
npm run ffmpeg -- --root ./media -- -i /input.wav -af 'agate=threshold=0.05:range=0.01:attack=2:release=80' -c:a pcm_s16le /gated.wav
```

## Options

All 12 options of the shared `agate/sidechaingate` class in declaration order. In this order `detection` comes before `link`, unlike acompressor. Positional values fill the options until the first named one.

| Option | Type | Default | Range |
|---|---|---|---|
| `level_in` | double | 1 | 0.015625–64 |
| `mode` | `downward`, `upward` or 0/1 | `downward` | |
| `range` | double | 0.06125 | 0–1 |
| `threshold` | double | 0.125 | 0–1 |
| `ratio` | double | 2 | 1–9000 |
| `attack` / `release` | double, ms | 20 / 250 | 0.01–9000 |
| `makeup` | double | 1 | 1–64 |
| `knee` | double | 2.828427125 | 1–8 |
| `detection` | `peak`, `rms` or 0/1 | `rms` | |
| `link` | `average`, `maximum` or 0/1 | `average` | |
| `level_sc` | double | 1 | 0.015625–64 |

Value syntax, range checks and `level_sc` (unused: `filter_frame` passes `level_in`) follow [acompressor](acompressor.md#options). The refusals are the same, with `agate` messages, plus:

- `enable`: native agate declares `AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC` and accepts `enable=`. The audio chain has no timeline, so `enable` is refused (`agate timeline enable is not implemented`), and `ctx->is_disabled` never holds.
- `sidechaingate` needs two inputs: `Unsupported audio filter: sidechaingate (...use -filter_complex)` in the linear chain; it runs in `-filter_complex` graphs ([sidechaingate](sidechaingate.md)).
- `mode=upward` with `threshold=0`: `log(0)` makes `thres` `-inf`, and every detected sample computes `(slope - thres) * ratio + thres = NaN`. Native accepts it and writes NaN. Ours refuses it before output: `agate upward mode with threshold 0 produces NaN gain; not implemented`. With `detection=rms` (the default) `lin_threshold` is the squared threshold, so any upward threshold below about 1.5e-162 underflows to the same `lin_threshold` 0 and the same NaN (probed: Native writes NaN for `agate=mode=upward:threshold=1e-170`). Ours refuses it before output too: `agate upward mode with an rms threshold that squares to 0 produces NaN gain; not implemented`. Downward `threshold=0` never detects (`lin_slope < 0` cannot hold) and is accepted.
- Runtime commands: native uses `ff_filter_process_command`. The chain has no command source.

## Execution

`formats()` is native's `['dbl']`. agate is a reframing stream step like acompressor, with the same frame, timestamp and reservation behaviour.

`agate_config_input`: `lin_threshold` is the threshold, squared for `rms`. The coefficients are `FFMIN(1., 1. / (time * sample_rate / 4000.))`, `lin_knee_stop = lin_threshold * sqrt(knee)` and `lin_knee_start = lin_threshold / sqrt(knee)`, and `thres`, `knee_start` and `knee_stop` are their logs.

Per sample, as `gate()`:

1. The detector is the same as acompressor's.
2. `lin_slope` is updated with one `fmadd`.
3. Detection is `lin_slope > lin_knee_start` (upward) or `lin_slope < lin_knee_stop` (downward), with `lin_slope > 0`.
4. The gain is `FFMAX(range, exp(gain - slope))`, where `gain = fmadd(slope - thres, ratio, thres)`. Inside the knee the Hermite curve replaces it. Its `p0 = fmadd(k - thres, ratio, thres)`, and the Hermite `fmadd` chain is the same as acompressor's (verified in `af_agate.o`).
5. `factor = level_in * gain * makeup`, in that order, and `dst = src * factor`.

`IS_FAKE_INFINITY(ratio)` (|ratio − 2^32| < 1, then 1000) cannot hold within the range, but it is ported.

With an upward gate and a large ratio, `exp()` overflows: native multiplies by an infinite gain and writes inf, or NaN on silent samples. The port stops when the factor first becomes non-finite: `agate gain is not finite; non-finite output is not implemented`. This can happen after output has been opened, because it depends on the signal.

## Evidence

- `tests/unit/audio-dynamics.test.ts`: parse results and refusals, including the detection/link order; negotiation, capabilities and reservations; bit-for-bit equality with an independent restatement of `gate()` (exact BigInt FMA at the `fmadd` sites) for 5 option sets × 1–3 channels × 4 frame splittings, including `threshold=0`; non-finite input and gain, unstable format, allocation and cancellation refusals.
- `tests/differential/audio-dynamics.test.ts` (darwin-arm64 byte comparisons):
  - grid: 9 agate option sets (both modes, links and detections, range 0/0.01/0.5/1, threshold 0–1, ratio 1–9000, knee 1/2/8, attack/release bounds, level_in 0.015625, makeup 64) on u8/s16/s32/f32/f64 input, 1–3 channels, f64/f32/s16 framecrc (405 comparisons);
  - synthesized real audio, composed chains, time selection, files and refusals, shared with acompressor ([acompressor evidence](acompressor.md#evidence)). The refusals include the upward overflow case, where Native exits 0.
- `tests/differential/audio-format-negotiation.test.ts`: the `['dbl']` list.

## Unsupported

FLAC input; `sidechaingate`; `enable` timelines; runtime commands; expressions, suffixes and constants; fractional integer options; quoting/escaping; upward mode with threshold 0 (or an rms threshold that squares to 0); non-finite samples or gains; automatic sample-rate conversion next to agate. Double output is claimed only for the pinned darwin-arm64 reference host.
