# aevalsrc and aeval

`aevalsrc` generates audio from one expression per channel. `aeval` computes each output channel from an expression over the input samples. Both are ported from pinned FFmpeg 9.0.2 `libavfilter/aeval.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`). Provenance is in `packages/avfilter/NOTICE-AEVAL`.

- `packages/avfilter/src/audio-source/aevalsrc.ts`: the source, plus the expression list, layout and sample-rate helpers that both filters share.
- `packages/avfilter/src/audio/aeval.ts`: the audio chain descriptor.

Both output planar double (`AV_SAMPLE_FMT_DBLP`) as Native does. The encoder's sample format is reached through the existing `convertAudioFrame` conversions.

## Expressions

- `exprs` is a `|`-separated list, split with `av_strtok`, so empty tokens are skipped.
- Each token is parsed separately, so every output channel keeps its own `st`/`ld` registers and `random` generators.
- With a channel layout, a short list repeats its last expression up to the layout's channel count. A longer list fails with Native's `Mismatch between the specified number of channel expressions ...` (EINVAL).
- Variables: `ch`, `n`, `nb_in_channels`, `nb_out_channels`, `t`, `s`.
- `val(ch)` (aeval only) reads `channel_values[FFMIN((int)ch, nb_in_channels-1)]`, with the arm64 saturating conversion and NaN as 0.
- libm calls use the libsystem_m ports (see [geq.md](geq.md#evaluator-extensions)). `sinh`, `cosh`, `tanh`, `atan`, `asin`, `acos`, `time()` and `print()` are refused.
- These checks run on the expression with its whitespace removed, because `av_expr_parse` strips `av_isspace` characters before parsing. So `sin h(t)` is refused as `sinh` and `ti me(0)` as `time`.
- Known limit: `sin`, `cos` and `tan` of |x| >= 524288.617 fail at run time with `Expression sin() of ... is beyond the reproduced libsystem_m range`. This is libsystem_m's Payne-Hanek threshold, and the large-argument reduction is not ported. The check cannot run before output opens, because the argument depends on `n`/`t` and the input samples. Native writes the full output. For example, `aevalsrc=sin(440*2*PI*t)` fails once t passes 189.64 s; `aevalsrc=sin(440*2*PI*t):d=200` stops with no bytes committed.

## aevalsrc

Options are `exprs`, `nb_samples`|`n` (INT 0..INT_MAX, default 1024), `sample_rate`|`s` (STRING through `ff_parse_sample_rate`, default `44100`), `duration`|`d` (DURATION, default -1) and `channel_layout`|`c`. Positional order: exprs, nb_samples, sample_rate, duration, channel_layout.

Init steps, in order:

1. An explicit layout is parsed (`Invalid channel layout '...'`) and the expressions are fitted to its channel count.
2. Without one, the expression count gives `av_channel_layout_default`.
3. Then the sample rate is parsed (`Invalid sample rate '...'`: the whole text must convert to an integer in [1, INT_MAX]).

Frames are produced as follows:

- Each activation computes `t = av_rescale(n, AV_TIME_BASE, sample_rate)` and ends once `t` reaches the duration.
- Frames have `nb_samples` samples, and the last one is cut to `av_rescale(duration, sample_rate, AV_TIME_BASE) - pts`.
- Per sample: `n` is the running count, `t = n * (double)1 / sample_rate`, `s` is the rate, `nb_out_channels` is the channel count, `nb_in_channels` is NaN, and `ch` stays 0 (the zeroed context).

aevalsrc runs through the zero-input `-filter_complex` path of `packages/avformat/src/audio-source-output.ts`, as sine and anullsrc do. It must be the graph's only node, feeding one PCM output (WAV, raw PCM, framecrc, framemd5, ...). An endless source needs `-t`, `-to` or `-frames`.

The `AudioSourceDefinition` contract gained `sampleFormat: 'dblp'` and `renderPlanar(samples, start, outputs)` for planar double sources. The planning pass only sizes frames.

## aeval

Options are `exprs` and `channel_layout`|`c`. The argument text goes through `av_get_token` twice, as Native's graph parser and `process_options` do, so `\,` and `'...'` work as in Native.

Output layout:

- `channel_layout=same`: the input layout. The expressions are fitted to the input channel count at configuration. The chain checks this in `constraint()` before output opens.
- Any other layout, or none: `FF_COUNT2LAYOUT(nb_channels)`, an unspecified order (`'<n> channels'`), whatever layout was named.

Per input frame:

- `t0 = TS2T(pts, time_base)`.
- Per sample: `n` counts across frames (reset at configuration), and `t = t0 + i * (double)1 / sample_rate`.
- Per output channel: `ch = j`.
- `nb_in_channels`, `nb_out_channels` and `s` are set at configuration.

Because `t` restarts from every frame's pts, the descriptor declares `nativeFrames`, and `reframes`/`allocatesFrames`.

Refused or failing forms:

- `enable=` and the generic options are refused.
- `val()` of a negative channel fails at run time. Native reads out of bounds there.

## Verification

- `tests/differential/audio-aeval.test.ts`:
  - 12 aevalsrc forms, each written as WAV pcm_f64le, WAV pcm_s16le, framemd5 (f32) and framecrc (s32), plus output limits and `-ss`/`-t`.
  - 10 aeval chains, with pcm_f64le and pcm_s16le output: same and explicit layouts, `val`, `ch`, `n`, `t`, state, random, and a volume step before aeval.
  - Native errors and refusals before output.
- `tests/unit/audio-aeval.test.ts`:
  - Expression list rules and sample-rate parsing.
  - aevalsrc frames against a per-sample restatement with `darwinSin`.
  - aeval parsing, layouts and per-sample evaluation.
  - The evaluator's `functions2` and `libm` tables.
- `tests/differential/audio-sources.test.ts`: the former "aevalsrc is not ported" refusal case now uses `anoisesrc`.
