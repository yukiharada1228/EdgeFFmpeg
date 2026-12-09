# asetpts

`asetpts` rewrites each audio frame's timestamp from an expression and keeps
its samples and frame boundaries (Native `libavfilter/setpts.c`). The
descriptor is `packages/avfilter/src/audio/asetpts.ts`; the output side is
`packages/avformat/src/retimed-output.ts`. Provenance is in
`packages/avfilter/NOTICE-ASETPTS`.

## Syntax

`asetpts` has one option, `expr` (default `PTS`). Parsing follows Native in
three layers:

1. **Graph level** (`av_get_token` with `[],;`): the chain splits only at
   commas outside `'...'` quotes and not escaped with `\`, so multi-argument
   functions need quoting or escaping: `-af "asetpts='if(gte(N,1024),PTS+64,PTS)'"`
   or `asetpts=max(PTS-600\,0)`. Quotes and escapes are then removed. An
   unquoted `[`, `]` or `;` (labels, several chains) is refused:
   `asetpts with filter graph syntax near '…' is not implemented`.
2. **Options** (`ff_filter_opt_parse`): the first value may omit `expr=`; a
   later value without a key fails (`No asetpts option name near …`); a
   repeated `expr` overrides; whitespace around keys and values is ignored; a
   trailing `:` adds nothing; a second quoting level is honoured
   (`asetpts=expr=\'min(PTS\,1000)\'`). The generic filter-context options
   that `av_opt_set_dict2` reaches through `AV_OPT_SEARCH_CHILDREN`
   (`threads`, `thread_type`, `extra_hw_frames`) are accepted in their plain
   forms (decimal integers in range, `auto`, `slice`) and change nothing;
   expression or flag-arithmetic values (`threads=1+1`, `thread_type=+slice`)
   are refused (`asetpts generic option … is not implemented`), out-of-range
   values and `enable` (no timeline support) fail as in Native. Any other key
   fails.
3. **Expression** (`libavutil/eval.c`, through the shared engine in
   `packages/avutil/src/expression`): whitespace is removed, then the grammar,
   unary signs, SI suffixes (`k`, `Ki`, `m`, ... and `B`) and the named
   constants `E`, `PI`, `PHI`, `QP2LAMBDA` behave as in Native.

### Implemented subset

Variables (all `setpts.c` names; values for audio on the link time base
`1/sample_rate`):

| Variable | Value |
|---|---|
| `PTS` | input timestamp in samples, NaN without one |
| `T` | `PTS * (1.0/SR)` (a double product, as `TS2T`) |
| `STARTPTS`, `STARTT` | `PTS`, `T` of the first timestamped frame |
| `T_CHANGE` | `T` of the first frame (no runtime commands) |
| `N` | samples before this frame |
| `NB_CONSUMED_SAMPLES` | the same running sample count |
| `S`, `NB_SAMPLES` | samples in this frame |
| `SR`, `SAMPLE_RATE` | the input sample rate |
| `TB` | `1.0/SR` |
| `PREV_INPTS`, `PREV_INT` | previous input `PTS`, `T` (NaN at first) |
| `PREV_OUTPTS`, `PREV_OUTT` | previous output timestamp and time (NaN at first) |
| `INTERLACED` | 0 |
| `FRAME_RATE`, `FR` | NaN |

Operators `+ - * /` (division by zero gives `x*INF` as in Native), unary signs,
parentheses and `;` sequences. Functions whose results are exact IEEE
operations on every reference: `if`, `ifnot`, `between`, `clip`, `min`, `max`,
`eq`, `gt`, `gte`, `lt`, `lte`, `not`, `isnan`, `isinf`, `floor`, `ceil`,
`trunc`, `round` (C `round`, half away from zero), `abs`, `sqrt`, `sgn`.

The result is converted like `D2TS`: truncation toward zero (not `llrint`).
So `N/SR/TB` is not always `N`: at 8000 Hz, `1017/8000/(1/8000)` truncates to
1016, and IMA WAV blocks of 1017 samples get timestamps 0, 1016, 2033.

### Refused expressions

Explicit `unsupported-filter` refusals, before any output opens, where Native
accepts the expression:

- `RTCTIME`, `RTCSTART`: `The nondeterministic asetpts variable <name> is not implemented`.
- every other `eval.c` function (`sin`, `exp`, `log`, `pow`, `mod`, `lerp`,
  `hypot`, `atan2`, `gcd`, `bitand`, `bitor`, `st`, `ld`, `random`, `randomi`,
  `time`, `print`, `while`, `taylor`, `root`, `squish`, `gauss`, ...):
  `The asetpts expression function <name>() is not implemented`. They depend on
  libm, FMA contraction, double-to-integer conversion or hidden state.
- `^`: `The asetpts expression operator ^ is not implemented`.
- hexadecimal numbers, `dB` suffixes and `inf`/`nan` literals.
- expressions over 256 characters or the engine's operation bound.
- a result that is NaN: Native turns it into `AV_NOPTS_VALUE` and the output
  stage substitutes the next expected timestamp; refused as
  `asetpts results without a timestamp (NaN) are not implemented` (for example
  `PTS/0*0`, or `PREV_OUTPTS` on the first frame).
- a result at or beyond ±2^63: refused instead of saturating.
- input timestamps that are not whole samples.

Invalid expressions (unknown names, unbalanced parentheses, wrong argument
counts, trailing operators) fail as in Native.

## Chains

The descriptor declares `clock: true` and `retime: true`. As with atrim, the
chain refuses every other step that is not stateless or that changes the rate
(`asetpts with the asetnsamples filter is not implemented`, also apad, adelay,
asetrate) and automatic resampling (`asetpts with sample rate conversion is
not implemented`). Stateless steps (volume, aformat, ...) and atrim may stand on
either side, and several asetpts steps may be chained: `atrim=...,asetpts=PTS-STARTPTS`
rebases a trim; `asetpts=PTS-STARTPTS,atrim=start=0.1` trims on the rebased
clock.

`retime` makes the chain report `retimes`. Because the expression runs once
per frame, every consumer feeds Native frame boundaries:

- **PCM/G.711 WAV and raw input** (`packages/avformat/src/index.ts`): input
  packets are read at the Native packet span (`pcmPacketSpan` or the
  demuxer's `packetSpan`) instead of the memory-plan size; a span beyond the
  PCM memory plan is refused (`resource-budget`). A planning pass runs the
  same chain and output stages over the same frame boundaries and timestamps
  with silent payloads, so refusals and the output sample count precede the
  output; the data pass must reproduce that count.
- **FLAC and IMA WAV decoded input** (`flac-transform.ts`): the counting pass
  already runs the whole chain before the output opens. A source whose frames
  could be split to fit the buffer budget is refused
  (`asetpts on FLAC frames beyond the buffer budget requires unsplit Native frame boundaries`).

Output time then follows the actual filtered timestamps, as for atrim
(`selectClockedOutput`): the output `atrim` with `starti=-ss` and
`durationi=` the recording time, the encoder's recording-time check, the
`-ss` shift (including `-copyts` on decoded input), then `-frames`.
The recording-time check is `av_compare_ts(pts, 1/rate, end, AV_TIME_BASE_Q)`:
exact, except that `av_rescale_rnd` returns `INT64_MIN` when
`pts*1000000/rate` overflows int64 (above about 7.38e16 at 8000 Hz, 4.07e17 at
44100 Hz), so such frames are kept and only the output `atrim` limits them
(`reachesRecordingTime`).

When the chain output needs an automatic conversion for the encoder (IMA's
`s16p`, a sample format or `-ac` change), Native inserts `aresample` after
`asetpts`, ahead of the output trim. `af_aresample.c` rescales each timestamp
by `rate*rate` on the `1/rate` link; past int64 that yields `INT64_MIN` and the
output timestamps follow `swr` state instead. Filtered timestamps whose
`|pts|*rate` exceeds int64 are therefore refused before output opens on those
paths (`asetpts timestamps whose sample-rate rescale overflows int64 before an
automatic sample format, channel or rate conversion are not implemented`).

## Output formats

How the output depends on the retimed timestamps (`retimedOutputMode`):

- **framecrc** prints them after `ffmpeg_mux.c`'s fix-up for
  `AVFMT_TS_NONSTRICT`: a DTS below the previous one becomes the previous one
  (PTS too), equal DTS stay, gaps stay. `asetpts=-PTS` prints all zeros, as
  Native does.
- **raw PCM** (`AVFMT_NOTIMESTAMPS`), **WAV with integer PCM** (codec tag 1,
  no fact chunk) and the data-hash muxers **md5**, **hash**, **streamhash**
  (`hashenc.c`) and **crc** (`crcenc.c`), which hash packet data only, ignore
  them; packets are restamped from zero.
- **every other container** (WAV with float or G.711 codecs, whose fact chunk
  counts `maxpts-minpts+last_duration`; AIFF; AU; W64; ...) may use them and
  has only been verified with gapless timestamps (each frame starts where the
  previous one ended, any origin). Gaps, overlaps or reordering are refused:
  `asetpts timestamps with gaps, overlaps or reordering are not implemented for <format> output`.

## Memory

No sample is allocated: frames are yielded with only the timestamp replaced.
The step reserves 256 state bytes (variables and expression registers). The
PCM planning pass holds one silent frame of the Native span.

## Evidence

- `tests/unit/asetpts.test.ts`: tokenizer and quoting levels, option rules,
  exact error and refusal messages, every variable, `TS2T`/`D2TS` rounding,
  NaN and range refusals, C `round`, chain flags and neighbour refusals,
  output modes, the framecrc DTS fix-up, gapless checks and the PCM budget
  refusal.
- `tests/differential/asetpts.test.ts`: 3,654 CLI comparisons with the pinned
  Native build (1,008 PCM WAV, 756 raw s16le, 945 FLAC, 945 IMA WAV).
  Twenty-one chains (rebases, `N/SR/TB`, sample-count clocks, shifts to
  negative timestamps, `T*SR`, gaps, overlaps, a reordering, quoted and
  escaped multi-argument functions, previous-frame variables, two asetpts,
  atrim before and after, stateless neighbours) under twelve input/output
  `-ss`/`-t`/`-to`/`-frames:a` profiles, `-copyts` on decoded input, framecrc,
  s16le and WAV output, plus `-ac 1` framecrc on PCM WAV. Every byte matches
  and every exit is 0. 96 more comparisons cover gapless timestamps into WAV
  `pcm_f32le`/`pcm_alaw`, AIFF and AU. The same file pins sixteen refusals
  before output opens (Native succeeds) and eight invalid syntaxes that fail
  in both builds, on all four inputs. Further Native comparisons cover
  `-t`/`-to`/`-ss -t`/`-frames:a` on timestamps whose recording-time rescale
  overflows (eight offsets from 4e17 to 9e18 and two straddling the 8000 Hz
  threshold; 256 comparisons on PCM WAV, raw, FLAC and a 44100 Hz PCM WAV),
  the aresample-overflow refusals with a matching control just inside int64
  (42 refusals, 8 comparisons), the generic context options (24 comparisons,
  refusals and failures in both builds) and gapped or reordered timestamps
  into md5, crc, streamhash and hash output (64 comparisons).
- `tests/integration/asetpts-r2.test.ts`: 480 workerd runs with R2 input and
  output (PCM WAV, raw and IMA WAV, ten chains, seven time profiles,
  `-copyts` on IMA, framecrc and s16le) match the Native output hashes, and
  three refusals leave the committed R2 output untouched.

Not established: NaN results (Native's next-timestamp substitution),
gapped timestamps in timestamp-writing containers, runtime `expr` commands,
checkpointing of a retimed stream, asetpts beside reframing/generating filters
or automatic resampling, the refused expression functions, cross-platform
certification.
