# sidechaingate

`sidechaingate` (`packages/avfilter/src/audio-graph/sidechain.ts`) gates its first input (`main`) by the level of its second input
(`sidechain`). It shares the two-input machinery, negotiation, scheduling, separate-file caveat and `asendcmd` runtime commands
with [sidechaincompress](sidechaincompress.md); this page lists what differs. The single-input variant is [agate](agate.md).

```sh
npm run ffmpeg -- --root ./media -- -i /voice_kick.wav -filter_complex \
  '[0]asplit[a][b];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[voice];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[kick];[voice][kick]sidechaingate=threshold=0.2:range=0.01:attack=1:release=50' \
  -c:a pcm_f64le /gated.wav
```

The upstream source is `libavfilter/af_agate.c` at the pinned commit (9.0.2, `946fcce07b6dcd0331c8cc609192aeff5e1924f8`):
the sidechaingate `activate` (identical in structure to sidechaincompress), `scquery_formats`, `scconfig_output` (which runs
`agate_config_input` on the main input) and `.process_command = ff_filter_process_command`. `gate()`, `output_gain` and the option
table are shared with the agate port. Provenance: `packages/avfilter/NOTICE-SIDECHAIN`.

## Options

The `agate/sidechaingate` class in declaration (positional) order; `detection` precedes `link`.

| Option | Values | Default |
|---|---|---|
| `level_in` | 0.015625 to 64 | 1 |
| `mode` | `downward` (0), `upward` (1) | downward |
| `range` | 0 to 1 (maximum gain reduction) | 0.06125 |
| `threshold` | 0 to 1 | 0.125 |
| `ratio` | 1 to 9000 | 2 |
| `attack` | 0.01 to 9000 ms | 20 |
| `release` | 0.01 to 9000 ms | 250 |
| `makeup` | 1 to 64 | 1 |
| `knee` | 1 to 8 | 2.828427125 |
| `detection` | `peak` (0), `rms` (1) | rms |
| `link` | `average` (0), `maximum` (1) | average |
| `level_sc` | 0.015625 to 64 (the sidechain gain) | 1 |

Value rules and Native-matching errors are those of [sidechaincompress](sidechaincompress.md#options). `sidechaingate` declares
`AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL`, so Native accepts `enable=`; it is refused here (`sidechaingate timeline enable is not
implemented`), as is an `enable` runtime command. As for agate, upward mode with threshold 0 (or an rms threshold that squares to
0) makes every detected gain NaN and is refused.

## Differences from sidechaincompress

- `gate()`: `factor = level_in * gain * makeup`, `gain = max(range, exp(gain - slope))` with the fused `(slope - thres) * ratio +
  thres` and knee interpolation of the reference object; detection above `lin_knee_start` (upward) or below `lin_knee_stop`
  (downward).
- `process_command` is plain `ff_filter_process_command`: the option changes, but `agate_config_input` does not run again. A
  `threshold`, `attack` or `release` command therefore has no audible effect (the derived thresholds and coefficients keep their
  configured values), while `ratio`, `range`, `makeup`, `knee`, `mode`, `detection`, `link`, `level_in` and `level_sc` act on the
  next processed sample. A `detection` change squares (or stops squaring) the detector input but keeps the configured
  `lin_threshold`. A runtime change that makes the gain non-finite (for example `mode upward` with threshold 0) is refused when it
  first occurs.

## Evidence

Shared with [sidechaincompress](sidechaincompress.md#evidence): 16 option rows (32 comparisons), the layout/format/EOF rows and 10
command rows of `tests/differential/sidechain-dynamics.test.ts`, and the gate half of `tests/unit/sidechain-dynamics.test.ts`
(including a check that a threshold command leaves the output unchanged and a makeup command does not).

No workerd, production Cloudflare, linux-x64 or compatibility certification evidence.
