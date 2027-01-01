# Audio source filters: sine and anullsrc

`sine` and `anullsrc` are zero-input audio sources. They run in a `-filter_complex` graph with no `-i`:

```
ffmpeg -filter_complex sine=f=440:d=2 out.wav
ffmpeg -filter_complex anullsrc=r=48000:cl=stereo -t 1 out.wav
```

They are adapted from pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/asrc_sine.c` and `libavfilter/asrc_anullsrc.c`. Provenance is in `packages/avfilter/NOTICE-AUDIO-SOURCES`.

| File | Role |
|---|---|
| `packages/avfilter/src/audio-source/sine.ts` | `sine` options, `make_sin_table`, `sampling_init`/`sampling_advance`, frame sizing and sample rendering |
| `packages/avfilter/src/audio-source/anullsrc.ts` | `anullsrc` options and frame sizing |
| `packages/avfilter/src/audio-source/options.ts` | AVOption parsing (`opt.c`), channel layout strings, `AudioSourceError` with the Native exit status |
| `packages/avfilter/src/audio-source/source.ts` | `parseAudioSource`, the source definition and instance contract |
| `packages/avformat/src/audio-source-output.ts` | The zero-input graph and the fftools output stages, dispatched from `createMediaBackend` |

## sine

`sine[=frequency:beep_factor:sample_rate:duration:samples_per_frame]`. Positional values follow that order; aliases (`f`, `b`, `r`, `d`) are skipped in the shorthand.

| Option | Type | Range, default |
|---|---|---|
| `frequency`, `f` | double | `[0, DBL_MAX]`, 440 |
| `beep_factor`, `b` | double | `[0, DBL_MAX]`, 0 (no beep) |
| `sample_rate`, `r` | int | `[1, INT_MAX]`, 44100 |
| `duration`, `d` | duration | `[0, INT64_MAX]` µs, 0 (endless) |
| `samples_per_frame` | expression string | `1024` |

Output is `s16` mono at `sample_rate`, with pts in `1/sample_rate` ticks starting at zero.

- `make_sin_table` builds a 32768-entry quarter-wave table by repeated bisection: each midpoint is `(u+v)` scaled by a `k` found with Newton's method on `n² k² = unit²` in `uint64`, at amplitude `4095 << 3`, then unshifted and mirrored. The port runs the `uint64` division in BigInt; every other step stays below 2^53.
- `sampling_init` reduces the frequency with `fmod` by the rate, takes `av_d2q(fmod(f, 1), INT_MAX / rate)` for the remainder denominator, stores `dphi` as `(uint32_t)(f·2^32/rate)` and the remainder with C `round`, and starts `phi_rem` at `(-den-1)/2` truncated toward zero. `sampling_advance` adds `dphi` to the 32-bit phase and carries one when the remainder becomes non-negative. Each sample reads `sin[phi >> 17]`.
- With `beep_factor`, the first `sample_rate/25` samples of every `sample_rate` samples add twice the table value of a second accumulator at `beep_factor·frequency` (the unreduced frequency).
- `samples_per_frame` is evaluated on every activation with `n` (frames sent so far), `pts`, `t = pts · av_q2d(TB)` and `TB`. The result goes through `lrint` (half to even) and an `int` assignment (low 32 bits; beyond int64 the darwin-arm64 build saturates to `INT64_MAX`, which keeps `-1`, and linux-x64 returns `INT64_MIN`, which keeps `0`). A result of 0 or less becomes 1024 and logs `nb samples expression evaluated to %d, defaulting to 1024`. The activation that ends the stream evaluates the expression too, so Native prints the warning one more time than there are frames, and so does this port. The warning is reported as a `warning` diagnostic.
- `duration` is rescaled with `av_rescale(duration, sample_rate, AV_TIME_BASE)` to the nearest sample. A result of zero means endless (`d=0.00001` at 44100 Hz never ends natively). The last frame is cut at the duration.

## anullsrc

`anullsrc[=channel_layout:sample_rate:nb_samples:duration]`.

| Option | Type | Range, default |
|---|---|---|
| `channel_layout`, `cl` | channel layout | `stereo` |
| `sample_rate`, `r` | int | `[1, INT_MAX]`, 44100 |
| `nb_samples`, `n` | int | `[1, 65535]`, 1024 |
| `duration`, `d` | duration | `[-1, INT64_MAX]` µs, -1 (endless) |

Frames hold `nb_samples` samples, and the last one is cut at the rescaled duration. A duration of 0 gives an empty output. A negative duration, either the default or an `av_rescale` overflow, means endless. `anullsrc` accepts any sample format, so the frames are produced directly in the encoder's format: `0x80` for `pcm_u8`, zero for every other format. G.711 encodes s16 zero.

`channel_layout` accepts the `av_channel_layout_from_string` forms that give a native-order layout:

- `channel_layout_map` names (`5.1`, `quad(side)`, `downmix`, `22.2`, ...);
- `+` lists of `channel_names` entries in ascending channel order (`FL+FR+LFE`);
- nonzero `strtoull` masks: decimal (`2` is FR alone), `0x` hexadecimal, or leading-zero octal.

`3c`, `3C`, `N channels`, `N channels (…)`, custom orders (`FR+FL`), `@` names, `ambisonic` and USR/AMBI ids are valid natively but refused here. Strings that no form accepts fail with EINVAL, as natively.

## Options and errors

Values go through the `opt.c` setters:

- Doubles and ints are `av_expr` expressions, with the `default`, `max`, `min`, `none` and `all` constants.
- A NaN result fails with EINVAL (`av_expr_parse_and_eval`).
- `write_number` checks the range and prints `Value %f for parameter '%s' out of range [%g - %g]`.
- Ints round with `llrint`.
- Durations use `av_parse_time` with microsecond truncation.
- The last key wins.

Diagnostics end with `Error applying option '<name>' to filter '<filter>': <reason>`. The exit status is Native's:

| Cause | Status |
|---|---|
| Out of range (ERANGE) | 222 |
| Unparseable value, unknown layout, bad expression (EINVAL) | 234 |
| Unknown option | 8 |
| `enable=` (ENOSYS) | 176 |

Quoted or escaped option values and the generic context options (`threads`, `thread_type`, `extra_hw_frames`) are refused with status 1. So are `samples_per_frame` expressions that use `st()`, `random()` or `randomi()`: Native evaluates the expression once per activation, not once per frame, so their state is not reproducible.

## The zero-input graph and output stages

`createMediaBackend` sends a command here when it has no input file and its `-filter_complex`/`-lavfi` graph names an audio source. It also catches a video source or an unported audio source, so those get an explicit refusal. The graph must be exactly one `sine` or `anullsrc`, with no instance name, and the command must have exactly one output.

Mapping follows `map_manual`:

- An unlabeled output maps automatically.
- A labeled output needs `-map [label]`.
- A missing map fails with `Output file does not contain any stream` (234).
- A wrong label fails with `Output with label '…' does not exist …` (234).
- A non-label map such as `-map 0` fails with status 234.

The fftools stages run on the source frames in Native order:

1. The encoder `aformat`. Only PCM codecs are accepted. `sine`'s s16 converts exactly to the codec's sample format. `-ar` and `-ac` are accepted only when they equal the source's own rate and default layout, so no resampling or remixing is needed.
2. `insert_trim`: `atrim` with `starti` set to the output `-ss` and `durationi` set to the recording time (`-t`, or `-to` minus `-ss`). A duration that rounds to zero samples disables the atrim limit.
3. The `ts_offset` shift by `-ss`.
4. `check_recording_time`: the encoder stops at the first frame whose shifted pts reaches the recording time. A positive `-t` that rounds to zero samples therefore still lets the first frame through.
5. `-frames`.

`-to` at or before `-ss` fails with `-to value smaller than -ss; aborting.` (234). Stages 2 to 4 are the shared `selectClockedOutput` of `clocked-output.ts`, which the asetpts and atrim paths use too.

Before the output opens, a planning pass runs the same source frames (sizes only, silent payloads) through the same stages. It fixes the output sample count that the WAV, AU and AIFF headers need, and it raises every refusal and budget failure. The generation pass then renders the samples and must agree with the plan.

The output is one packet per frame (PCM encoders have a variable frame size), with pts/dts at the frame position. The supported muxers are WAV, W64, AU, AIFF, raw PCM, `framecrc`, `framemd5`, `framehash`, `md5`, `crc`, `hash` and `null`. WAV and W64 write the layout mask, using WAVEFORMATEXTENSIBLE for masks beyond the canonical mono/stereo ones, including 64-bit masks. The frame-listing headers name the layout with `av_channel_layout_describe`. AIFF other than mono or stereo is refused: the AIFF muxer here writes a channel bitmap, where Native writes a layout tag.

## Refused forms

Every refusal happens before any output is opened, with status 1 unless Native itself fails:

- `-f lavfi` inputs: the libavdevice lavfi input device is not ported.
- Video sources (`testsrc`, `color`, `nullsrc`, ...) and the other audio sources (`aevalsrc`, `anoisesrc`, ...).
- Any filter chained after or beside the source, several sources, several graphs, instance names.
- Sample-rate or channel conversion, stream copy (Native status 234), non-PCM codecs, more than one output, `-an`, and global or output options outside the list above.
- Endless sources without an output `-t`, `-to` or `-frames`: Native never ends.
- Frames larger than the buffer budget (`resource-budget`).
- `sine` durations whose sample count overflows int64.

## Paths

The linear media backend (`createMediaBackend`) and the CLI launcher (`tools/cli/run.mjs`) run these graphs. The timed/actor video backend refuses them because it requires rawvideo inputs. The graph lowering (`lowerIndependentCommand`) and the checkpointed audio pipeline take input-fed audio only, so zero-input graphs are not routed there.

## Evidence

- `tests/differential/audio-sources.test.ts` compares byte for byte against the pinned darwin-arm64 Native:
  - 48 `sine`/`anullsrc` option forms, each written as framecrc, framemd5 and WAV;
  - output `-t`/`-to`/`-ss`/`-frames` on bounded and endless sources, as framecrc and WAV;
  - every PCM codec as framemd5;
  - raw, WAV, W64, AU, AIFF, md5 and crc outputs, with labels;
  - `-ar`/`-ac` equal to the source;
  - the `null` muxer;
  - the CLI launcher.

  It also checks Native's status for each rejected form, and that no output is created.
- `tests/unit/audio-sources.test.ts` independently restates `make_sin_table`, the phase accumulator (in closed form), the beep schedule and the frame sizing. It also covers option parsing and statuses, the layout forms, `%g` formatting, the backend's WAV bytes and its refusals before opening output.

## aevalsrc

`aevalsrc` (planar double, `renderPlanar`) shares this output path; see [aeval.md](aeval.md).
