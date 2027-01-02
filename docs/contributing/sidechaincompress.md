# sidechaincompress

`sidechaincompress` (`packages/avfilter/src/audio-graph/sidechain.ts`) compresses its first input (`main`) by a gain that its
second input (`sidechain`) drives, for example ducking a voice under a kick or music under speech. It has two inputs, so it runs
in `-filter_complex` graphs on the [audio graph runtime](audio-filter-graph.md); in a linear `-af` chain it is refused like
Native (`Unsupported audio filter: sidechaincompress (... a simple filtergraph needs exactly 1 input and 1 output, so use
-filter_complex)`). The gate variant is [sidechaingate](sidechaingate.md).

```sh
npm run ffmpeg -- --root ./media -- -i /voice_kick.wav -filter_complex \
  '[0]asplit[a][b];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[voice];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[kick];[voice][kick]sidechaincompress=threshold=0.02:ratio=8:attack=1:release=80' \
  -c:a pcm_f64le /ducked.wav
```

The upstream source is `libavfilter/af_sidechaincompress.c` at the pinned commit (9.0.2, `946fcce07b6dcd0331c8cc609192aeff5e1924f8`):
`activate`, `query_formats`, `config_output` and `process_command`. The per-sample `compressor()`, `output_gain`,
`compressor_config_output` and the option table are the ones the [acompressor](acompressor.md) port already uses
(`packages/avfilter/src/audio/dynamics.ts`), split into a configuration step and a per-call function that takes a separate
sidechain buffer, its channel count and `level_sc`; acompressor calls them with `scsrc = src` and `level_sc = level_in` and is
unchanged. Provenance: `packages/avfilter/NOTICE-SIDECHAIN`.

## Options

The `acompressor/sidechaincompress` class, in declaration (positional) order. All are runtime options.

| Option | Values | Default |
|---|---|---|
| `level_in` | 0.015625 to 64 | 1 |
| `mode` | `downward` (0), `upward` (1) | downward |
| `threshold` | 0.000976563 to 1 | 0.125 |
| `ratio` | 1 to 20 | 2 |
| `attack` | 0.01 to 2000 ms | 20 |
| `release` | 0.01 to 9000 ms | 250 |
| `makeup` | 1 to 64 | 1 |
| `knee` | 1 to 8 | 2.82843 |
| `link` | `average` (0), `maximum` (1) | average |
| `detection` | `peak` (0), `rms` (1) | rms |
| `level_sc` | 0.015625 to 64 (the sidechain gain; unlike acompressor it is used) | 1 |
| `mix` | 0 to 1 | 1 |

Doubles take plain decimals (strtod, which `Number` reproduces); integers take their unit constants or decimal integers.
Out-of-range values, unknown options and too many positional values fail like Native (exit 222, 8 and 234). Expressions,
SI/dB suffixes, option constants (`default`, `min`, `max`), quoting inside the option string and `enable` (Native:
`Timeline ('enable' option) not supported`, exit 176) are refused.

## Behaviour

- Negotiation: `ff_set_sample_formats_from_list2` with `dbl` only, shared by every pad; the sidechain pad gets its own
  `ff_all_channel_counts()` and the generic code links the main input's layout to the output. So the output has the main
  input's channel layout, the sidechain keeps any channel count, and other input formats reach the filter through the
  runtime's auto-inserted converters (`auto_aresample_N`, format change only). Both pads share the sample rate list: inputs with
  different rates are refused before output (`... need the automatic aresample conversion Native inserts, which is not
  implemented`).
- `activate`: `FF_FILTER_FORWARD_STATUS_BACK_ALL`, then `ff_inlink_consume_frame` on the main input and on the sidechain, each
  frame written to that pad's `AVAudioFifo`; if both FIFOs hold samples, `min` of the two sizes is read from each, processed by
  `compressor()` and sent with `pts = s->pts` (from 0, advanced by the sample count since the output time base is the main
  input's 1/sample_rate). Then `FF_FILTER_FORWARD_STATUS` for the main input and for the sidechain: whichever pad acknowledges
  EOF first ends the output, and FIFO samples the other pad never matched are dropped. Otherwise an empty FIFO's pad is requested
  when the output wants a frame. The output therefore has `min(main, sidechain)` samples when both pads are fed from one input.
- `compressor()`: the detector reads the sidechain (`|x * level_sc|` linked by average or maximum over the sidechain's
  channels, squared for rms), updates `lin_slope` with the fused multiply-add of the reference object, and the gain multiplies
  `src * level_in` of every main channel by `gain * makeup * mix + (1 - mix)` (fused). `log`/`exp` are the reference host's
  libm ([darwin-libm](darwin-libm.md)).
- `process_command` (runtime commands from [asendcmd](#runtime-commands)): `ff_filter_process_command` looks the option up
  (constants such as `upward` are not options: `ENOSYS`, the next matching filter is tried), `av_opt_set` changes it (an
  out-of-range or empty value fails and changes nothing), and on success `compressor_config_output` runs again, so threshold,
  knee, ratio, attack and release changes take effect immediately. An argument Native would evaluate as an expression is refused.
- Non-finite input samples and non-finite gains are refused (`Non-finite sidechaincompress input is not implemented`,
  `sidechaincompress gain is not finite; ...`). Both FIFOs count towards `maxResidentBytes`.

## Runtime commands

`asendcmd` (`packages/avfilter/src/audio-graph/asendcmd.ts`, from `libavfilter/f_sendcmd.c`) is an audio graph filter here:
`commands`/`c` (positional) with `START[-END] [FLAGS] TARGET COMMAND ARG` intervals separated by `;`, commands by `,`, `#`
comments, `av_get_token` quoting, flags `enter`/`leave` (prefix-matched, `+`/`|` separated; default `enter`), intervals sorted by
start time then index. On each frame with a timestamp, an interval that the timestamp (`av_rescale_q` to microseconds) enters or
leaves fires its matching commands through `avfilter_graph_send_command(..., AVFILTER_CMD_FLAG_ONE)`: the first parsed filter in
graph order whose instance name (`Parsed_<name>_<index>` or `<name>@<id>`), filter name, or `all` matches and that does not
answer `ENOSYS` takes the command; `ping` answers from any filter; `enable` fails with `AVERROR_PATCHWELCOME` on filters without
timeline support. The command's result is only logged, as in Native. Syntax errors fail like Native (exit 234). Refused:
`filename`/`f` (command files), `[expr]` commands, `enable` commands reaching sidechaingate (its internal timeline), and commands
reaching amix's runtime options (`weights`, `normalize`). The frame reaches asendcmd's output after the commands run, so a command
applies to the samples the target has not processed yet when that frame passes, as the pinned scheduler orders it.

```sh
npm run ffmpeg -- --root ./media -- -i /voice_kick.wav -filter_complex \
  "[0]asplit[a][b];[a]asendcmd=c='0.5 sidechaincompress threshold 0.01;1.2 sidechaincompress ratio 20',join=inputs=1:channel_layout=mono:map=0.0-FC[v];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[k];[v][k]sidechaincompress" \
  -c:a pcm_f64le -f framemd5 /ducked.md5
```

## Separate input files

Native's filter thread receives the two demuxers' frames in thread arrival order. Because both filters consume whatever is queued
and stop at the first EOF, the length of Native's output varies between runs when the pads come from separate files (recorded in
[the known difference](../../compat/known-differences/sidechain-arrival-order.json)); the samples over the common length do not.
Edge requests inputs like `choose_input` and always outputs `min(main, sidechain)` samples, the longest Native outcome. Byte-exact
claims cover graphs fed from one input file.

## Evidence

- `tests/unit/sidechain-dynamics.test.ts`: option parsing for both filters; 192 graph-API runs (both filters, 8 option sets each,
  6 channel/frame-size shapes, both pads ending first) against an independent restatement of `compressor()`/`gate()` with exact
  BigInt multiply-adds; negotiation and conversions; asendcmd parsing, sorting and errors; `process_command` results; the command
  timing against the restatement; non-finite refusals, budgets and cancellation.
- `tests/differential/sidechain-dynamics.test.ts`: byte-exact against the pinned reference on macOS arm64 on the CLI path: every
  option class of both filters on a voice ducked by a kick (68 rows, f64 framemd5 and scalar s16 WAV), channel-count mismatches
  (mono/stereo/3.0/4.0 sidechains), asplit-, amix-, amerge- and join-fed sidechains, acrossfade-lengthened pads so either pad
  reaches EOF first, s16/f32/f64/FLAC/raw inputs, 44.1 kHz f64 stereo, several muxers and a chained sidechain pair (86 rows),
  30 asendcmd rows, a programmatic graph-API framemd5 run, separate-file runs checked as prefixes of Edge's output over six Native
  runs each, and 28 refusals with Native's status where Native also fails.

No workerd, production Cloudflare, linux-x64 or compatibility certification evidence.
