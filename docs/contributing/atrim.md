# atrim

`atrim` keeps one contiguous interval of the audio stream and keeps the
original timestamps (Native `libavfilter/trim.c`). The descriptor is
`packages/avfilter/src/audio/atrim.ts`; it plans with `planAudioTrim` in
`count()` and runs `trimAudio` in `stream()`. Provenance is in
`packages/avfilter/NOTICE-ATRIM` and `NOTICE-AUDIO-TRIM`.

## Syntax

Options follow Native's AVOption table and `ff_filter_opt_parse`:

| Option | Alias | Value | Range |
|---|---|---|---|
| `start` | `starti` | time duration (`[-]S[.frac][s\|ms\|us]`, `[-]HH:MM:SS` needs escaping and is refused) | signed 64-bit µs |
| `end` | `endi` | time duration | signed 64-bit µs |
| `start_pts` | | integer, in 1/sample-rate ticks | signed 64-bit |
| `end_pts` | | integer | signed 64-bit |
| `duration` | `durationi` | time duration | ≥ 0 |
| `start_sample` | | integer | ≥ -1 |
| `end_sample` | | integer | ≥ 0 |

Positional values follow the shorthand order `start, end, start_pts, end_pts,
duration, start_sample, end_sample`: an alias that shares its field with the
previous option is skipped, so `atrim=0.1:0.2` is `start=0.1:end=0.2`. After the
first `key=value`, a positional value fails (`No atrim option name near …`).
As in `av_opt_get_key_value`, whitespace around a key and around a value is
ignored (`atrim=0.1 :0.2`, `end =0.2`, `start_sample= 500`), and a trailing `:`
ends the options without adding an empty one (`atrim=0.1:`). Durations follow
`av_parse_time`: only a leading `-` negates the total, and the seconds part may
then carry its own whitespace and sign (`- 0.1` is -0.1 s; `--1.95` is 0.05 s).
A repeated option or alias overrides the earlier one. Several start
constraints choose the earliest; several end constraints choose the latest; a
duration that rounds to zero ticks is disabled.

Refused explicitly (`unsupported-filter`, before any output is opened):

- integer values that are not plain decimal literals (`1.5`, `1e3`, expressions):
  `Only integer atrim <name> values are implemented`. Native evaluates them as
  expressions.
- integer literals beyond ±2^53: `atrim <name> beyond 2^53 is not implemented`.
  Native converts them through a double.
- quoting or escaping: `Quoted or escaped atrim options are not implemented`.

Invalid values fail as in Native (unknown option, out-of-range sample/duration,
unparsable duration, empty positional value).

## Planning and clock origin

`count()` needs the input clock origin (`AudioCountContext.origin`) when the
selection reads timestamps (`start`, `end`, `start_pts`, `end_pts`); without it
the plan fails with `atrim timestamp selection requires a known input clock
origin`. Selections that only count received samples (`start_sample`,
`end_sample`, `duration`) plan without a clock, and leave the origin unknown.
The step's packet change is `packets.selection`, so the first kept frame keeps
its partial length.

The descriptor declares `clock: true`. That makes the chain `clocked`; the
consumers then:

- **PCM/G.711 input** (`packages/avformat/src/index.ts`) pass origin `0`: decoded
  timestamps start at zero after input `-ss`/`-t` (this path refuses
  `-copyts`). Output time is planned with `planClockedOutput`
  (`packages/avformat/src/clocked-output.ts`) on the filter output's packet
  sections and origin.
- **FLAC and IMA WAV decoded input** (`flac-transform.ts`,
  `flac-timed-buffered.ts`) run the trim on the actual frame timestamps,
  including `-copyts` (origin at the input seek point). Output time runs
  `selectClockedOutput` on the filtered timestamps instead of the sample-ordinal
  output trim.

Native's output stage is reproduced in both forms: an output `atrim` with
`starti=-ss` and `durationi=` the recording time on the filtered clock, the
encoder's recording-time check (the first frame whose shifted timestamp reaches
`-t`, or `-to` minus `-ss`, ends the stream), the `-ss` timestamp shift and
`-frames`. Without `-ss`, nothing is shifted and the recording time applies to
the unshifted timestamps, so `atrim=start=0.1 -t 0.15` keeps whole frames up to
the first one starting at or after 0.15 s.

## Refused combinations

- Any other chain step that is not stateless, or that changes the rate:
  `atrim with the <name> filter is not implemented` (asetnsamples, apad,
  adelay, asetrate and every stream-only filter). anull, volume, aformat and
  other stateless steps are accepted on either side, and several atrim steps
  may be chained.
- Automatic sample-rate conversion (`-ar` that changes the rate):
  `atrim with sample rate conversion is not implemented` (also
  `unsupported-filter`, on PCM, FLAC and IMA ADPCM input). The resampler's
  timestamp handling after a shifted clock has no evidence.
- `asetpts` is registered as a separate clocked step; atrim and asetpts may be
  chained in either order. Its own rules and refusals are in
  [asetpts](asetpts.md).
- Output time selection on frames without timestamps, or with timestamps that
  are not whole sample ticks, fails explicitly in the decoded path.

`-ac 1`/`-ac 2` channel conversion runs after the chain and is accepted.

## Format negotiation and memory

atrim accepts every sample format (`formats()` is `'all'`) and never changes
sample values. It allocates nothing: output frames are borrowed views of the
input planes. It reserves 32 state bytes (its counters).

## Evidence

- `tests/unit/atrim.test.ts`: syntax, exact messages, planning with and without
  an origin, packet sections, reservations, negotiation, neighbour and rate
  refusals, stream output, `planClockedOutput` and `selectClockedOutput`.
- `tests/differential/atrim.test.ts`: 1,920 CLI comparisons with the pinned
  Native build (720 PCM WAV, 600 FLAC, 600 IMA WAV). Twenty chains (start/end,
  positional, duration, samples, pts, aliases, negative start, greedy
  min/max, empty and past-EOF selections, volume/aformat on either side,
  chained atrim) under twelve time profiles (none, input `-ss`, `-t`,
  `-ss`+`-t`, output `-ss`, `-t`, `-ss`+`-t`, `-to`, `-frames:a`, a sub-sample
  `-t`, `-t 0`, input and output `-ss` together), `-copyts` for the decoded
  inputs, framecrc (timestamps and frame boundaries) and s16le output, plus
  `-ac 1` framecrc on PCM WAV. Every byte matches and every exit is 0. The same
  file pins the refusals above before output opens, and that invalid syntax
  fails in both builds.
- `tests/integration/atrim-r2.test.ts`: 340 workerd runs with R2 input and
  output (PCM and IMA WAV, ten chains, seven time profiles, `-copyts` on IMA,
  framecrc and s16le) match the Native output hashes, and the rate refusal
  leaves no R2 output.

Not established: checkpointing of a trim, timestamp discontinuities inside a
source, atrim beside reframing/generating filters, atrim with automatic
resampling, cross-platform certification.
