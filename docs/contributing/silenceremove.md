# silenceremove

`silenceremove` (`packages/avfilter/src/audio/silenceremove.ts`) removes silence from the start, the end or the middle of audio, as in
the common podcast invocation:

```sh
npm run ffmpeg -- --root ./media -- -cpuflags 0 -i /talk.wav -af silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_threshold=-50dB /trimmed.wav
```

It is a stream descriptor added through the [audio filter registry](audio-filter-registry.md). The upstream sources are
`libavfilter/af_silenceremove.c` and `libavfilter/silenceremove_template.c` at the pinned commit (9.0.2,
`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-SILENCEREMOVE`.

## Options

`silenceremove_options` has no aliases, so positional values follow the table order. Values go through `set_string_number`
(`av_expr_parse_and_eval` with the option unit's constants first, then `default`, `max`, `min`, `none`, `all`) or the
`AV_OPT_TYPE_DURATION` setter, with `write_number`'s range check and Native's messages and statuses.

| Option | Type | Range | Default |
|---|---|---|---|
| `start_periods` | int | 0 to 9000 | 0 |
| `start_duration` | duration | 0 to INT32_MAX µs | 0 |
| `start_threshold` | double | 0 to DBL_MAX | 0 |
| `start_silence` | duration | 0 to INT32_MAX µs | 0 |
| `start_mode` | int, unit `mode`: `any` 0, `all` 1 | 0 to 1 | `any` |
| `stop_periods` | int | -9000 to 9000 | 0 |
| `stop_duration`, `stop_threshold`, `stop_silence` | as the start options | | 0 |
| `stop_mode` | int, unit `mode` | 0 to 1 | `all` |
| `detection` | int, unit: `avg` 0, `rms` 1, `peak` 2, `median` 3, `ptp` 4, `dev` 5 | 0 to 5 | `rms` |
| `window` | duration | 0 to 100 s | 0.02 s |
| `timestamp` | int, unit: `write` 0, `copy` 1 | 0 to 1 | `write` |

- A unit constant is looked up by exact name first (`av_opt_find`), so `detection=peak` is 2. In an expression the unit's
  names come before the generic ones: `start_mode=all+0` is 1 (the unit's `all`), while `detection=all` is -1 (the generic
  `all`) and fails the range check, as natively.
- Thresholds accept the `dB` suffix (`-50dB` is `exp2(log2(10) * -50/20)`). The host `exp2` is not reproduced bit for bit, so the
  ±1 ulp neighbours are kept: a flt threshold that rounds differently across them is refused when the stream is configured, and
  a dbl detection value whose comparison differs across them fails (the CLI planning pass finds it before output opens).
  `Math.pow` matched the host for every half-dB value from -120 to 0 dB.
- `init`: a negative `stop_periods` sets `restart` and keeps its magnitude.
- `config_input`: `av_rescale(x, sample_rate, AV_TIME_BASE)` (round half away from zero) for the window and the four durations,
  the window at least one sample. Durations of 2^31 samples or more are refused.
- Refused before output: timeline `enable` (Native accepts it: the filter reads `ctx->is_disabled`), the generic `threads`,
  `thread_type` and `extra_hw_frames`, quoting and escapes, and expressions with function calls. Runtime commands are not
  reachable: the chain has no command interface.

## Engine

`SilenceRemover` is `SilenceRemoveContext` with the flt or dbl template instantiation:

- Both sides (start, stop) have a window of `window` samples, a cache (1 value per channel for avg/rms, 2 for dev, `window` for
  peak/median/ptp), a queue of `silence + 1` samples and per-channel `front`/`back` indices, all zero-initialised as
  `av_calloc` and `clear_windows` leave them.
- `queue_sample`, the detector loop, `filter_start` (including `flush`, which writes the queued samples backwards from the
  queue position, duplicating the current sample as the C does) and `filter_stop` (the `found_nonsilence` latch, `restart`,
  the `stop_silence` countdown) follow the template line by line.
- The detectors: `avg` and `rms` keep a running sum over the current fill; `dev` a sum and a sum of squares; `peak`, `median`
  and `ptp` the `PEAKS` monotonic queue with Native's value-equality eviction and its initial state (not a true sliding
  maximum: the unit test's restatement keeps the queue).
- `filter_frame`: with both start and stop periods, the start pass runs over the frame first and the stop pass reads its
  output in place. The stream of output samples does not depend on how the input is split into frames; the unit test checks
  this on three splits.
- `activate`: with `start_periods=1`, `stop_periods=0` and the start found, frames pass whole (restamped under `write`); with
  neither, frames pass unchanged. At EOF nothing is flushed: queued samples are dropped, as natively.
- Timestamps: `timestamp=write` stamps each output frame with `next_pts` (the first input pts plus the samples output so far),
  `copy` with the input frame's pts. Frames that produce no sample are dropped. Time bases other than 1/sample_rate are
  refused.

### Arithmetic

From the pinned darwin-arm64 object `af_silenceremove.o` (the compute callbacks are called through function pointers, so
their code is not inlined):

- `compute_rms` and `compute_dev` contract `cache += x*x; cache -= px*px` into `fmadd` and `fmsub`: one rounding each,
  in float for flt (`fma32`) and double for dbl (`fma64`, both from swresample).
- `FMAX` is `fmaxnm` (`-0` and NaN give `+0`); the window size is converted with `scvtf`; flt thresholds are narrowed to
  float; every other operation is one IEEE operation in the template type (`Math.fround` for flt). Float division and square
  root through double are correctly rounded to float.
- Non-finite samples are refused.

## Formats and chain

`formats()` returns `FILTER_SAMPLEFMTS(AV_SAMPLE_FMT_FLT, AV_SAMPLE_FMT_DBL)`: u8, s16, s32, flt and their planar forms work in
flt, dbl and dblp in dbl, and an f64 encoder pulls a flt input to dbl, as Native's merge does. Integer outputs therefore need
`-cpuflags 0`, as every float-to-integer conversion on the PCM path.

The step declares `clock`, `retime` and `contentTiming` (like atempo): output counts and timestamps depend on the samples, so
the PCM CLI path runs a planning pass over the decoded input before it opens the output, feeds Native frame boundaries, and
selects output time and muxes on the actual frame timestamps. FLAC input is accepted (native decoder frames) without input time
selection; framemd5 output from FLAC input, FLAC time selection and FLAC encoding after `-af` are refused by the existing FLAC
paths. `count()` is an upper bound (every input sample once, plus one start flush). `reserve()` declares both windows, caches and
queues at the working width.

## Evidence

Native evidence is the pinned darwin-arm64 reference (`.build/reference/ffmpeg`) at test time. Inputs are built by the pinned
build from `sine`, `anullsrc`, `anoisesrc` and `concat`: speech-like bursts with digital silence, the same bursts over a -62 dB
noise floor, stereo bursts offset between channels, an f64 signal with a noise floor near 0.01, raw s16 and FLAC.

`tests/differential/silenceremove.test.ts`:

| Test | Comparisons |
|---|---|
| podcast invocation, start/stop periods, durations, kept silence, `stop_periods=-1`, pass-through forms, window 0 | 57 rows (19 chains × WAV, framemd5, podcast WAV) |
| every detection × three windows on flt (s16 WAV) and dbl (f64 WAV), any/all modes on stereo, thresholds in dB and linear form | 53 rows |
| raw input, `timestamp=copy`, input and output time options, neighbours (volume, aformat), s32/u8/AIFF/md5/framecrc outputs, FLAC input | 22 rows |
| the library chain API on WAV packet boundaries: framemd5 pts, size and md5 | 3 chains |
| 14 option errors with Native's status and text; 12 refusals of forms Native runs, with nothing opened | 26 |

The shared negotiation test (`tests/differential/audio-format-negotiation.test.ts`) includes a `silenceremove` stand-in; it now
covers 36,400 cases.

`tests/unit/silenceremove.test.ts` (8 tests) covers option parsing, sizes, an independent whole-signal restatement (plain
arrays, the exact BigInt multiply-add for the contracted updates) over 288 cases of every detection, mode, period and silence
setting on flt and dbl with three frame splits, the chain capabilities and negotiation, reservations and the state budget,
timestamps, and the non-finite, timestamp and cancellation refusals.

No workerd, production Cloudflare, linux-x64 or compatibility certification evidence.
