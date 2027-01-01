# alimiter lookahead limiter

The bounded linear audio chain accepts `alimiter`, adapted from `libavfilter/af_alimiter.c` at the pinned FFmpeg 9.0.2 commit `946fcce07b6dcd0331c8cc609192aeff5e1924f8` (provenance in `packages/avfilter/NOTICE-ALIMITER`). The descriptor is `packages/avfilter/src/audio/alimiter.ts`, a stream step registered with one line in `packages/avfilter/src/audio/registry.ts`. This is partial compatibility for the raw PCM, WAV and framecrc CLI paths and for direct `compileAudioFilterChain(...).process()` use. FLAC input is refused before decoding (no FLAC evidence is declared).

```sh
npm run ffmpeg -- --root ./media -- -i /input.wav -af 'alimiter=limit=0.5:attack=7:release=30:latency=1' -c:a pcm_s16le /limited.wav
```

## Syntax

`alimiter[=level_in:level_out:limit:attack:release:asc:asc_level:level:latency]`, positionally in that order or by name (the last value wins).

| Option | Type | Range, default |
|---|---|---|
| `level_in`, `level_out` | `AV_OPT_TYPE_DOUBLE` | [0.015625, 64], 1 |
| `limit` | `AV_OPT_TYPE_DOUBLE` | [0.0625, 1], 1 |
| `attack` (ms) | `AV_OPT_TYPE_DOUBLE` | [0.1, 80], 5 |
| `release` (ms) | `AV_OPT_TYPE_DOUBLE` | [1, 8000], 50 |
| `asc` | `AV_OPT_TYPE_BOOL` | 0 |
| `asc_level` | `AV_OPT_TYPE_DOUBLE` | [0, 1], 0.5 |
| `level` | `AV_OPT_TYPE_BOOL` | 1 |
| `latency` | `AV_OPT_TYPE_BOOL` | 0 |

Double options accept plain decimal literals (sign, fraction and exponent allowed). Booleans accept the `AV_OPT_TYPE_BOOL` spellings (`1`, `0`, `true`, `yes`, `on`, ...). Out-of-range values fail as natively: `Value 2.000000 for parameter 'limit' out of range [0.0625 - 1]`.

## Kernel

`init()` stores `attack/1000.` and `release/1000.` and `asc_coeff = pow(0.5, asc_level - 0.5) * 2 * -1`; the reference build compiles the latter to `exp2(0.5 - asc_level) * -2`, which uses the host-libm `exp2` restatement in `darwin-libm.ts` (see [compand](compand.md)). `config_input()` allocates `obuffer_size = (int)(sample_rate*channels*100 / 1000. + channels)` entries and uses a lookahead of `buffer_size = (int)(sample_rate * attack * channels)` interleaved samples rounded down to whole frames; `attack` below one frame fails natively and here with `Attack is too small.`. With `latency=1`, `in_trim = out_pad = buffer_size/channels - 1`.

`filter_frame()` runs in packed `dbl` exactly as the C loop does: `level_in` scaling into the ring, the per-frame peak, the `nextpos`/`nextdelta` queue with its integer `%` and `/` arithmetic, `get_rdelta()` with auto release, the `att` update and the `1e-13`/`1e-14` clamps, `av_clipd` to `±limit` (restated as `FFMIN(FFMAX(a, -limit), limit)`, so a NaN sample becomes `-limit` and infinities the nearest bound, as natively) and `level`/`level_out` scaling. `af_alimiter.o` contains no fused multiply-add and calls no libm function other than `exp2` in `init()`, so the double arithmetic is platform-independent.

`in_trim` swallows the first output samples. Each `filter_frame` pushes a `MetaItem {pts, nb_samples}` and pops one only when it outputs, and the output timestamp follows the native rule (`next_out_pts` when the meta is contiguous, the meta pts otherwise). At end of input `request_frame()` feeds `out_pad` zero samples in frames of at most 1024 through the same path, so the output has exactly as many samples as the input.

## Negotiation and packets

`formats()` is `['dbl']` (`FILTER_SINGLE_SAMPLEFMT(AV_SAMPLE_FMT_DBL)`); every source format converts to `dbl`, and the encoder conversion follows the registry model. Automatic sample-rate conversion around the step is refused (`alimiter with sample rate conversion is not implemented`).

Without latency the output frames are the input frames. With `latency=1` the step declares `generatesOutput` and its `count()` describes the packets: the input sections clipped by the first `latency` samples, then a trailing run of `latency` samples in 1024-sample frames. The chain passes the input packet span to `count()` (`AudioCountContext.span`, known until the first step that may regroup frames).

## Refused forms

- Native errors: out-of-range values, unknown options, invalid booleans, `Attack is too small.`.
- Native accepts, not implemented: option expressions, SI suffixes, hexadecimal and named constants (`alimiter limit value '1/2' is not implemented (plain decimal numbers only)`), timeline `enable=` (`alimiter timeline enable is not implemented`; native declares generic timeline support), generic options such as `threads`, and runtime commands (native `process_command`).
- `latency=1` when the first input frame is no longer than the trim (`alimiter latency=1 with a first input frame no longer than its lookahead produces Native timestamps that are not reproduced`). Native then keeps that frame's `MetaItem` queued, so its flush frames take timestamps from a lagging meta (or from `AV_NOPTS_VALUE` when the whole input is trimmed): framecrc timestamps go backwards and the WAV `fact` count of float output changes. It is refused at planning when the packet span or input length shows it, and in the stream at end of input otherwise. Inputs whose first frame is longer than the trim (the usual WAV packet sizes with the default attack) run normally.
- Auto release reaching `nextpos == -1` (a stale queue entry), where native reads `buffer[-1]` before the lookahead buffer — undefined behaviour whose value is heap content: `alimiter auto-release lookahead read outside its buffer is not reproducible`. This is data dependent and fails when reached, before the affected sample is output.
- A lookahead buffer above the buffer budget (`alimiter lookahead buffer exceeds allocation limit`, or the CLI's resource-budget refusal), missing or non-sample-aligned timestamps, unstable input formats and cancellation.

## Evidence

- `tests/unit/alimiter.test.ts`: option parsing and refusals, `config_input` geometry, an independent naive restatement of `filter_frame` compared sample for sample over 8 option sets × 3 channel layouts × 5 frame splits, the latency stream (trim, MetaItem timestamps, flush) against the restatement, the planning refusals and packet plan, capabilities, negotiation and reservations.
- `tests/differential/alimiter.test.ts` (pinned macOS arm64 reference `1b86106f…ab92`): 477 byte-exact comparisons. Mono s16 44100 Hz, stereo s16 22050 Hz (amix), 5.1 f32 48000 Hz (join), stereo f64 8000 Hz over full scale and mono s32 16000 Hz sources generated from lavfi `sine`; f64le raw, s16/f32/f64 WAV files and framecrc output; 10 plain option sets (240 comparisons, runs on every host), 5 auto-release sets (125, macOS arm64 only because of `exp2`), output `-t/-ss/-to/-frames:a`, composed chains and short inputs around the trim (112). 39 refusals are checked with native status and no output file.
