# astats

`astats` (Native `libavfilter/af_astats.c`) passes audio through unchanged and measures it. Its output is the report
`uninit` prints, as in `ffmpeg -i in.wav -af astats -f null -`, and, with `metadata=1`, `lavfi.astats.*` metadata on every
frame. The descriptor is in `packages/avfilter/src/audio/astats.ts`; the host `log2()` it needs is `darwinLog2` in
`packages/avfilter/src/audio/darwin-libm.ts` (see [darwin-libm](darwin-libm.md)). Provenance is recorded in
`packages/avfilter/NOTICE-ASTATS` and `packages/avfilter/NOTICE-DARWIN-LIBM`.

## Paths and log lines

astats runs on the PCM WAV and raw PCM CLI path (`createMediaBackend`) and through the library chain API
(`compileAudioFilterChain`). Like volumedetect (see [volumedetect and silencedetect](volumedetect-silencedetect.md)), it
declares `logs: 'uninit'`: its lines are `filter-log` diagnostics `[Parsed_astats_<index>] <line>`, Native's
`[Parsed_astats_0 @ 0x...]` without the instance address, printed after the output ends in `avfilter_graph_free` order
(instance 0, then the last down to 1). They share the `ExecResult.diagnostics` retention cap.

Native prints nothing when `fg_create` frees the parsed probe graph: `uninit` calls `print_stats` only when `nb_channels` is
set, which `config_output` does, so the descriptor has no `parsedUninit`. An empty input prints nothing either: the real
graph is configured at EOF, but every channel has `nb_samples == 0` and `used == 0`, so `print_stats` skips the channels and
returns before `Overall`.

`reset` and `metadata` follow Native's frame boundaries (the reset counts frames, and `set_metadata` runs per frame and also
rewrites `min_sigma_x2`/`max_sigma_x2` of channels whose window is not yet full). The descriptor therefore declares `clock` and
`retime`, as ebur128 does: the PCM path then feeds Native's input frames (the demuxer's packet span) after a silent planning
pass, and forwards log lines only in the output pass. Timestamps pass
through unchanged. The cost of that declaration is the clock-chain rule: stateful or rate-changing neighbours
(`highpass,astats`, `astats,volumedetect`) are refused. Stateless neighbours (`anull`, `aformat`) and several astats
instances are accepted.

## Options

In AVOption order, which is also the positional order (`astats=0.02:1:3:DC_offset:none`):

| Option | Type | Default | Range |
|---|---|---|---|
| `length` | AV_OPT_TYPE_DOUBLE | 0.05 | [0, 10] |
| `metadata` | AV_OPT_TYPE_BOOL | 0 | [0, 1] |
| `reset` | AV_OPT_TYPE_INT | 0 | [0, INT_MAX] |
| `measure_perchannel` | AV_OPT_TYPE_FLAGS, unit `measure` | all (UINT_MAX) | [0, UINT_MAX] |
| `measure_overall` | AV_OPT_TYPE_FLAGS, unit `measure` | all (UINT_MAX) | [0, UINT_MAX] |

The flags take `+`/`-` term lists over `none`, `all`, `Bit_depth`, `Crest_factor`, `DC_offset`, `Dynamic_range`, `Entropy`,
`Flat_factor`, `Max_difference`, `Max_level`, `Mean_difference`, `Min_difference`, `Min_level`, `Noise_floor`,
`Noise_floor_count`, `Number_of_Infs`, `Number_of_NaNs`, `Number_of_denormals`, `Number_of_samples`, `Peak_count`,
`Peak_level`, `RMS_difference`, `RMS_level`, `RMS_peak`, `RMS_trough`, `Zero_crossings`, `Zero_crossings_rate` and
`Abs_Peak_count` (`measure_perchannel=all-Entropy`, `measure_overall=+Peak_level`), parsed by the shared audio-source
option parser (`set_string_number` for flags). Errors carry opt.c's text; the candidate exits with status 1 for every
option error (the project convention shared with silencedetect and ebur128), not Native's status listed here:

| Case | Native status | Message |
|---|---|---|
| `length=11`, `length=-0.5`, `reset=-1` | 222 | `Value 11.000000 for parameter 'length' out of range [0 - 10]; Error applying option 'length' to filter 'astats': Result too large` |
| `metadata=2` | 234 | `Unable to parse "metadata" option value "2" as boolean` |
| `measure_perchannel=foo`, `measure_overall=Peak_level+bar`, `length=abc` | 234 | `Unable to parse "measure_perchannel" option value "foo"` |
| `x=1` | 8 | `Error applying option 'x' to filter 'astats': Option not found` |
| `0.1:0:1:none:none:9` | 234 | `No option name near '9'` |
| `enable=1` | 176 | `Timeline ('enable' option) not supported with filter 'astats'` |

Function-call expressions (`length=exp(-3)`), the generic `threads`/`thread_type`/`extra_hw_frames` options and quoting are
refused as unimplemented.

## Formats

The native list is `s16, s16p, s32, s32p, s64, s64p, flt, fltp, dbl, dblp`. It is declared whole, so negotiation merges
it with the neighbours and the encoder as Native does: because FILTER_SAMPLEFMTS shares one list between the two links,
the encoder decides the working format (`-c:a pcm_f32le` keeps a float input in `flt`; the default `pcm_s16le` of
`-f null`/`-f framemd5` converts it to `s16`, which needs `-cpuflags 0` like every float-to-integer conversion on this path).
u8 input converts to `s16`. A negotiation that picks `s64`/`s64p` would fail explicitly; none of the shared negotiation
test's cases does (astats refuses exactly the 262 cases aphaser and silencedetect refuse).

## Statistics

`AudioStatistics` holds the `AudioStatsContext` of one configured instance. `config_output` runs at the first frame:
`tc_samples = FFMAX(length * rate + 0.5, 1)` (one `fmadd`, truncated), `mult = exp(-1 / length / rate)` with the host
`exp()`, and the bit depth from the format's bytes per sample (16, 32, 32 and 64). `filter_frame` resets every `reset`
frames before measuring (`last_non_zero` and `lasti` survive a reset, as in C, so the first nonzero sample after it is
compared with the last one before it) and sets `used` once a frame has samples.

When every requested measurement is Min/Max/Peak level (`(measure_overall | measure_perchannel) & ~MEASURE_MINMAXPEAK` is
zero), `filter_channel` runs only `update_minmax` and sets `nmin`/`nmax` per frame. Otherwise `update_stat` runs per sample,
ported from `af_astats.o`:

- `d` is the sample, `nd` the normalized sample (`d / 32767.0` or `d / 2147483647.0` for integers, `d` for floats).
- Five fused multiply-adds as the object code fuses them: `sigma_x2`, `avg_sigma_x2 = fma(avg, mult, nd * ((1 - mult) * nd))`,
  `diff1_sum_x2`, `min_runs` and `max_runs`.
- The sample's int64 for the bit-depth masks: the integer itself; for flt `llrint(float(d * 2^31))`, for dbl `llrint(d * 2^63)`,
  each the inlined `frintx` (round half to even) and saturating `fcvtzs` (1.0 * 2^63 is `INT64_MAX`, NaN is 0). The masks
  are kept as pairs of uint32 halves.
- The entropy histogram index is `lrint(av_clipd(|nd|, 0, 1) * 8191)`, where `av_clipd` is `fmaxnm`/`fminnm` (a NaN lands in
  bin 0). `calc_entropy` accumulates `entry * log2(entry)` by `fmadd` over the bins above 1e-8 and divides by -13; `log2` is
  `darwinLog2`, because V8's `Math.log2` differs from the host on about 0.8% of arguments.
- `calc_noise_floor` is the upstream deque over the last `tc_samples` magnitudes. It removes its front whenever the dropped
  sample's magnitude equals it, even when the front is a later sample of the same magnitude, so the noise floor is not
  always the sliding maximum (the unit test shows a case); the port keeps that.
- NaN follows C: comparisons are false, so a NaN never becomes min or max; `FFMAX(max_diff, NaN)` is NaN until the next
  difference; `FFSIGN(NaN)` counts as negative for zero crossings; `sigma_x2 ? ... : 1` is true for NaN.
- `fpclassify` counts NaNs, infinities and denormals of the float sample for flt and of the double for dbl (float denormals
  are below 2^-126).

`print_stats` and `set_metadata` are ported separately, with their differences kept: the per-channel `RMS through dB` and
the overall one are skipped when `min_sigma_x2` is exactly 1; the printed crest factor uses `nmin`/`nmax` and the metadata
one `min`/`max`; `Peak count` prints as PRId64 per channel and `%f` overall, while the metadata uses `(float)` counts; the
overall NaN/Inf/denormal counts divide in float (`uint64 / (float)channels`); the metadata writes `Abs_Peak_count` under the
key `Peak_count`, replacing the value just set (av_dict_set keeps one entry, moved as `dictSet` does). `nb_samples - 1` and
`nb_samples - channels` are uint64, so a one-sample input prints `nan` for the mean and RMS differences.

`%f` is `formatFixed(value, 6)`, round-half-even on the binary value like the host printf (1/128 prints `0.007812`), with
`nan` for either sign of NaN, as darwin's printf prints it. `set_meta`'s values are cut to 127 characters like its 128-byte
`snprintf` buffer (`DBL_MAX` for a `Min_difference` without differences). Metadata keys are `lavfi.astats.<channel>.<key>`
and `lavfi.astats.<key>` (the overall keys carry `Overall.`, except the three `Number of ...` ones), appended to the frame's
incoming metadata in av_dict_set order.

## Resources

The reservation is one converted frame in flight plus, per channel, the two `tc_samples` windows, the 8192-entry histogram
and 512 bytes of scalar state. `length=10` at 48 kHz needs 7.7 MB per channel: the PCM plan refuses it with `resource-budget`
when it exceeds `maxBufferBytes` (the CLI launcher's default is 64 KiB, which is below even one channel's state with the default
window, because the histogram alone takes 64 KiB; pass `--max-buffer-bytes`).

## Refused

Output `-t`/`-to`/`-frames` (Native's filter keeps receiving frames until the output trim's EOF reaches it), stateful or
rate-changing neighbours, FLAC input (`FLAC input to astats requires additional Native evidence`), IMA ADPCM WAV input,
the `s64`/`s64p` working formats, function-call expressions, generic options, timeline `enable`, quoting, `-filter_complex`
and the timed video backend. All refusals happen before any output is opened.

## Evidence

`tests/differential/astats.test.ts`, byte-exact against the pinned reference at test time on darwin-arm64:

- 2,190 lines over 36 rows: every input (mono/stereo/6-channel s16, s32, flt, dbl, u8, digital silence, empty, one sample,
  five-second stereo, raw s16le, full scale, and float/double inputs with NaN, infinities, denormals and values beyond full
  scale) with null and framemd5 output, plus the default `pcm_s16le` encoder on float/s32 input and WAV/raw outputs.
- 4,539 lines over 119 rows: 17 option sets (both flag lists, `none`, `+`/`-` terms, the min/max-only loop, reset 1/3/7,
  length 0/0.01/0.5, positional options, `metadata=1` with and without reset) on seven inputs.
- 550 lines over 10 rows: planar working formats through `aformat`, `anull`, three instances, input `-ss`/`-t`/`-to` and `-ac`.
- 115 lines over 2 rows with `length=10` and `length=7.5` under a 32 MiB buffer budget, and its refusal under 1 MiB.
- `lavfi.astats.*` metadata through the library chain API against Native's `ametadata=mode=print` on Native frame
  boundaries, for ten chains over s16/s32/flt/dbl, 1/2/6 channels, reset, a window of 0.2 s and the min/max-only loop.
- 10 option errors with opt.c's messages (Native's statuses are checked against the table; the candidate only has to fail), 8 refusals, the CLI launcher and the timed backend's refusal.

`tests/unit/astats.test.ts` restates `print_stats` from the definitions over whole inputs (final extremes, finished runs,
a brute-force window maximum, BigInt masks, an fma independent of darwin-libm.ts) for four formats, packed and planar, on
several frame splits, plus reset, the min/max-only loop, the upstream quirks, metadata, bit depths, options and the host
`log2()` fixture. The shared negotiation test now covers 41,650 cases. No workerd, production Cloudflare, linux-x64 or
compatibility certification evidence.
