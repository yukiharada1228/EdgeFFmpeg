# volumedetect and silencedetect

`volumedetect` (Native `libavfilter/af_volumedetect.c`) and `silencedetect` (`libavfilter/af_silencedetect.c`) pass
audio through unchanged. Their output is what they log, as in `ffmpeg -i in.wav -af volumedetect -f null -` and
`-af silencedetect=n=-30dB:d=0.5 -f null -`. The descriptors are in `packages/avfilter/src/audio/volumedetect.ts` and
`packages/avfilter/src/audio/silencedetect.ts`. `av_ts2timestr` and C's `%.*f` are in `packages/avutil/src/timestamp.ts`.
Provenance is recorded in `packages/avfilter/NOTICE-VOLUMEDETECT`, `packages/avfilter/NOTICE-SILENCEDETECT` and
`packages/avutil/NOTICE`.

## Log lines

The project does not reproduce ffmpeg's stderr. Filter log lines go out as execution diagnostics with code
`filter-log` and the message `[Parsed_<filter>_<index>] <line>`. This follows the existing sine warning
(`[Parsed_sine_0] nb samples expression evaluated to 0, ...`). Native's prefix is
`[Parsed_volumedetect_0 @ 0x...]`, and the instance address is dropped. The differential test keeps only the
volumedetect/silencedetect lines of Native's stderr (at the default `info` level, with `-hide_banner -nostats`),
masks the address the same way, and compares the two lists line for line.

The `ExecResult.diagnostics` retention limit also bounds the lines. Each entry counts 128 bytes plus two per
character of its code and message against `maxBufferBytes`, roughly 240 analysis lines with the CLI launcher's
default 64 KiB budget. Past it, later lines are
dropped, the list ends with `diagnostics-truncated`, and the run still exits 0. A silencedetect run with many
silences therefore loses its later lines, including volumedetect's final statistics: 20 s of `anoisesrc=a=0.002`
through `silencedetect=n=0.001:d=0,volumedetect` prints 479,052 lines in Native, and the launcher keeps only the
first ones. Callers that need every line must raise `maxBufferBytes`. The CLI launcher (`tools/cli/run.mjs`) prints
the retained lines in its JSON summary.

The chain gives steps that log one path for their lines. A descriptor declares `logs: 'uninit'` (volumedetect) or
`logs: 'frame'` (silencedetect) and calls `options.stepLog(message, phase)`. `AudioFilterChain.process()` handles the
two phases differently:

- `frame` lines go straight to the caller's `AudioFilterProcessOptions.log(instance, message)`.
- `uninit` lines are held until the chain's output ends, either because the input ended or because the consumer
  closed the chain after its last sample. They are then printed in `avfilter_graph_free` order: instance 0 first,
  then the last instance down to instance 1, because `ff_filter_graph_remove_filter` swaps the last filter into the
  freed slot. After a failure no uninit lines are printed.

The chain also reports two things about logging:

- `chain.logging` names the first logging step.
- `chain.parsedLog()` returns the lines ffmpeg prints when `fg_create` frees the parsed graph of a simple filtergraph.
  ffmpeg parses that graph once to find its pads, before the real graph exists. For volumedetect the line is
  `n_samples: 0`. It prints in every Native run, before `Stream mapping`.

Two `frame` loggers in one chain are refused, because the interleaving of their lines follows Native's filter
scheduling: `More than one frame-logging filter (silencedetect, silencedetect) in a chain is not implemented`.

The PCM CLI path emits `parsedLog()` once the input is open and its time options are checked, because Native opens
every input before `fg_create`: an invalid input `-ss`/`-to` pair or a missing input prints no parse-graph line. An
existing output without `-y` still gets the line, as in Native. The path then runs the chain with `log` once over
the real input. If the muxer never pulls the chain, the path drains the decoded input through it. That covers an
output `-ss` at or past the end of the input, where no sample reaches the output but Native's filter sees every frame
before the output trim, and an empty input. Native configures the real graph at EOF from the decoder parameters and
frees it, so an empty WAV prints `n_samples: 0` twice.

## volumedetect

volumedetect has no options. `volumedetect=1` fails with `No option name near '1'`, and `volumedetect=enable=1` with
`Timeline ('enable' option) not supported with filter 'volumedetect'`. An unknown name gives `Option not found`.
The generic thread options are refused as unimplemented.

Its format list is `s16, s16p`. Other inputs convert like Native's auto-inserted aresample. For float, s32 and u8
sources that conversion needs `-cpuflags 0`, as elsewhere on this path. `print_stats` reads the 0x10001-entry
histogram only through four values, as long as `shift = av_log2(nb_samples >> 33)` is 0 (below 2^34 samples):

- the sample count;
- the uint64 sum of `(i - 0x8000)^2 * histogram[i]`;
- the largest magnitude present (`max_volume`; -32768 counts as 32768);
- the 92 `histdb` buckets `(int)logdb(x*x)`.

`VolumeStatistics` keeps these four values exactly, with partial sums of squares in doubles below 2^53 and then
BigInt. It refuses an input of 2^34 samples or more, where `print_stats` would shift the histogram. It prints:

- `n_samples: <n>`, and if n is nonzero:
- `mean_volume: <%.1f of -logdb((power + n/2) / n)> dB`, then `max_volume: ... dB`;
- `histogram_<i>db: <count>` from the first nonempty bucket while the running sum is below `n / 1000`. Fewer than
  1000 samples print no histogram line.

`%.1f` is `formatFixed`: round-half-even on the exact binary value, as the host printf does. A full-scale square
wave prints `mean_volume: -0.0 dB` and `max_volume: 0.0 dB`. `logdb` uses V8 `Math.log10`.
`tools/volumedetect-probe/logdb.c` checks it against the reference host's libm:

- For every |x| in 0..32768, the histdb bucket and the max_volume text match (the sha256 of the probe's output is in
  `tests/fixtures/volumedetect-silencedetect/logdb.json`).
- Over every mean power 0..2^30, the only power whose `%.1f` text changes within 8 ulp of `-logdb(power)` is 2^30,
  where `log10(1)` is exact.

## silencedetect

Options, in AVOption order (the shorthand order is n, d, mono):

| Option | Type | Default | Range |
|---|---|---|---|
| `n`, `noise` | AV_OPT_TYPE_DOUBLE | 0.001 | [0, DBL_MAX] |
| `d`, `duration` | AV_OPT_TYPE_DURATION | 2 s | [0, 86400 s] |
| `mono`, `m` | AV_OPT_TYPE_BOOL | 0 | [0, 1] |

The noise value goes through `av_expr` with the `default`/`max`/`min`/`none`/`all` constants and `av_strtod`
suffixes, including `dB` (`ff_exp10(x / 20)` as `exp2(M_LOG2_10 * x / 20)`). Expressions that call a function are
refused. The duration goes through `av_parse_time`. The boolean follows `set_string_bool`: `auto` is -1 (out of
range), `av_match_name`'s case-insensitive true/false names are accepted, and anything else goes through `strtol` over
the whole value. An empty value is 0. A long that overflows saturates, and the `int` keeps its low 32 bits, so
`m=4294967297` is 1 and `m=-99999999999999999999` is 0, as in Native.

| Case | Native status | Candidate message |
|---|---|---|
| `n=-1`, `n=1e400` | 222 | `Value -1.000000 for parameter 'n' out of range [0 - 1.79769e+308]; Error applying option 'n' to filter 'silencedetect': Result too large` (`Value inf ...`) |
| `d=-1`, `d=86400.000001` | 222 | `Value -1.000000 for parameter 'd' out of range [0 - 86400]` ... |
| `m=2`, `mono=auto` | 234 | `Unable to parse "m" option value "2" as boolean; ... Invalid argument` |
| `d=abc` | 234 | `Unable to parse "d" option value "abc" as duration` |
| `n=abc`, `n=nan`, `n=` | 234 | `Unable to parse "n" option value "abc"` |
| `x=1` | 8 | `Error applying option 'x' to filter 'silencedetect': Option not found` |
| `1:1:1:9` | 234 | `No option name near '9'` |
| `enable=1` | 176 | `Timeline ('enable' option) not supported with filter 'silencedetect'` |

`config_input` converts the duration to samples with `av_rescale`, rounding to nearest. It then sets the working
threshold for the negotiated format:

- `s16`, `s32`: `noise * INT16_MAX` or `noise * INT32_MAX`. `af_silencedetect.o` converts it with a saturating
  `fcvtzs` into a 32-bit register and compares the sign-extended sample with it and with its 32-bit negation. There is
  no int16 wrap, so `n=1.5` on s16 makes every sample silent.
- `flt`: `(float)noise`.
- `dbl`: noise itself.

The format list is `dbl, dblp, flt, fltp, s32, s32p, s16, s16p`, the same list as aphaser. u8 converts like Native.

`SilenceDetector` ports `update()` as written:

- There is one `nb_null_samples`/`start` pair per independent channel: every channel in mono mode, otherwise one
  pair counting interleaved samples against `duration * channels`.
- `silence_start` is `pts + av_rescale_q(current/channels + 1 - notify*independent/channels)`. With `d=0` it is the
  sample after the first silent one.
- `silence_end` is at `current/channels`, together with `silence_duration`.
- In mono mode each line starts with `channel: <c> | `.
- At uninit, a silence still open ends at the last frame's end.

The times are `av_ts_make_time_string2`: six significant fractional digits below 1, otherwise six decimals. The host's
round-half-even tie shows at 48375/48000, which prints `1.007812`. Trailing zeros and non-digits are cut with the C
loop, including its `buf[0]` test and the 31-character limit. `tools/volumedetect-probe/ts2timestr.c` records 680 host
results in `tests/fixtures/volumedetect-silencedetect/ts2timestr.json`, and `tools/volumedetect-probe/log10.c` checks
the precision's `floor(log10)` at powers of ten.

Frame metadata: the frame that triggers an event carries `lavfi.silence_start`, `lavfi.silence_end` and
`lavfi.silence_duration`, with a `.<channel + 1>` suffix in mono mode. They go into `AudioFrameData.metadata`, a new
optional ordered record, with `av_dict_set` semantics: an existing key (case-insensitive) is replaced by moving the
last entry into its slot, and the new entry is appended. Metadata only reaches library callers. No muxer on this path
writes it, and later steps that build fresh frames drop it.

The dB suffix is the only libm-dependent value. `Math.pow(2, x)` differs from the reference host's `exp2` by one ulp
for some values (3 of 3,802 tested, `tools/volumedetect-probe/db.c`; the glibc port `glibcExp2` differs in 9). The
step therefore keeps the noise value's neighbours one ulp either side, and handles them by format:

- For an integer or float working format, `reserve()` refuses the value before output if the working threshold
  differs across the three values. The first frame refuses it too, for library callers. An example is
  `20*log10(13/32767)` dB, where `noise * 32767` lands within an ulp of 13.
- For dbl, a sample whose magnitude equals the threshold or its lower neighbour fails the run.

Plain decimals and arithmetic expressions are exact.

## Chain and CLI

Both filters are stream steps on the PCM WAV and raw PCM CLI path and on the library chain API (`compileAudioFilterChain`).
In Native, `-ac` converts after the chain, so the analysis sees the input channels; the candidate's remix after the
chain matches that. Input `-ss`/`-t`/`-to` and output `-ss` match as well, because the filters see exactly the
selected input, including an output `-ss` at or past its end.

The following are refused before any output exists:

- output `-t`, `-to` and `-frames` (`volumedetect with an output -t, -to or -frames limit is not implemented`).
  Native's filter keeps receiving frames until the output trim's EOF reaches it. With `-t 1` it analysed 49,152 of
  44,100 samples;
- retiming chains, whose planning pass would run the step twice (`volumedetect with the aresample filter is not
  implemented`), and clock neighbours (`asetpts with the silencedetect filter is not implemented`);
- sample rate conversion (`volumedetect with sample rate conversion is not implemented`);
- FLAC and IMA ADPCM WAV input, function-call expressions, quoting, the generic thread options and two frame loggers;
- chains whose native format merge the model cannot reproduce (52 volumedetect and 262 silencedetect cases of the
  shared negotiation test);
- `-filter_complex` graphs and the timed video backend.

Memory: `reserve()` declares one frame plus the histdb counters (volumedetect) or the per-channel state
(silencedetect). A buffer budget below that is refused with `resource-budget`.

## Evidence

`tests/differential/volumedetect-silencedetect.test.ts` compares with the pinned reference binary at test time
(darwin-arm64, sha256 `1b86106f...ab92`). In every row the analysis lines must match line for line and the output
must match byte for byte (framemd5, WAV, raw s16le; null-muxer rows compare lines only):

- volumedetect, 32 rows and 161 lines: s16/s32/f32/f64/u8 WAV, raw s16le, 1/2/6 channels, empty, one-sample,
  six-second and full-scale inputs, as null and framemd5, plus WAV and raw outputs;
- silencedetect, 121 rows and 7,318 lines: eight option sets (defaults, `-30dB`/0.5 s, mono, positional, `d=0`, a
  noise above full scale) on the same inputs, `d=0` over noise, and WAV outputs;
- 29 rows and 145 lines:
  - planar working formats;
  - neighbours (aformat, volume, anull, highpass, apad);
  - both filters in one chain, and two and three volumedetect instances (free order 0, 3, 1);
  - input `-ss`/`-t`/`-to`, output `-ss` and `-ac`;
  - eight boolean spellings;
- output `-ss` at or past the end of the input, 11 rows and 61 lines (`tail.wav` at 1.85, 1.899, 1.9, 1.95 and
  2.5 s, `mono44.wav` at 5 and 10 s, with input `-ss`, and an empty input);
- no parse-graph line when the input fails first (invalid `-ss`/`-to`, missing input), and the line before an
  existing output without `-y`;
- the diagnostics retention cap: the launcher's default budget keeps a prefix of Native's 479,052 lines and ends
  with `diagnostics-truncated`;
- two dB values where Math.pow and the host exp2 differ but the threshold does not, and a refused boundary value;
- `lavfi.silence_*` metadata and lines through the library chain API on Native frame boundaries, against Native's
  `ametadata=mode=print`;
- the CLI launcher;
- 14 option errors with Native's statuses, 11 refusals before output, the timed backend and a buffer-budget refusal.

`tests/unit/volumedetect-silencedetect.test.ts` compares the statistics with a literal restatement of `print_stats`
over the full histogram, and silence lines with a whole-input restatement on several frame splits. It also checks
the probe fixtures, `formatFixed`, the metadata order, the thresholds, option parsing and the chain contract.
`tests/differential/audio-format-negotiation.test.ts` adds both format lists to the shared negotiation model.

There is no workerd, production Cloudflare or linux-x64 evidence. On linux-x64 the reference uses glibc `log10`
and `exp2`. The dB guard covers the one-ulp exp2 difference, but the log10 facts above were recorded on darwin only.
