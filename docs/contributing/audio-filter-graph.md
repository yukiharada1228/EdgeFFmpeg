# Complex audio filter graphs: amix, amerge, join, asplit, acrossfade, sidechaincompress, sidechaingate, asendcmd

`-filter_complex` (or `-lavfi`) graphs that name `amix`, `amerge`, `join`, `asplit`, `acrossfade`, `sidechaincompress`, `sidechaingate` or `asendcmd` run on a scoped port of the libavfilter activation runtime, with multiple audio inputs and multiple outputs. Sources are pinned FFmpeg 9.0.2 (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) `libavfilter/af_amix.c`, `af_amerge.c`, `af_join.c`, `split.c`, `af_afade.c` (acrossfade), `af_sidechaincompress.c`, `af_agate.c` (sidechaingate), `f_sendcmd.c` (asendcmd), the activation core of `avfilter.c`/`avfiltergraph.c`/`buffersrc.c`/`buffersink.c`/`framequeue.c`, `af_aresample.c` (format-only converters) and the filter thread of `fftools/ffmpeg_filter.c`. Provenance: `packages/avfilter/NOTICE-AUDIO-GRAPH`, `NOTICE-AMIX`, `NOTICE-AMERGE`, `NOTICE-JOIN`, `NOTICE-ASPLIT`, `NOTICE-ACROSSFADE`, `NOTICE-SIDECHAIN`.

```sh
npm run ffmpeg -- --root ./media -- -cpuflags 0 -i /a.wav -i /b.wav -filter_complex 'amix=weights=1 2' /mix.wav
npm run ffmpeg -- --root ./media -- -i /mono.wav -i /stereo.flac -filter_complex '[1][0]amerge,asplit[x][y]' -map '[x]' /merged.wav -map '[y]' -f framemd5 /merged.md5
```

The linear chain (`-af`, [audio filters](audio-filters.md)) is unchanged; this is a separate path selected when any graph filter is one of the eight names. Every other filter in such a graph is refused (`Unsupported filter in audio filter graph: <name>`), including the video command filter `sendcmd`. `asendcmd` delivers runtime commands to the sidechain filters ([sidechaincompress](sidechaincompress.md#runtime-commands)).

## Layout

| File | Role |
|---|---|
| `packages/avfilter/src/audio-graph/engine.ts` | Links (frame queue, `status_in`/`status_out`, `frame_wanted_out`, `frame_blocked_in`), `ff_filter_frame`, `ff_request_frame`, `ff_inlink_consume_frame`/`consume_samples` (`take_samples`, `ff_framequeue_skip_samples`), `filter_activate_default`, `ff_filter_graph_run_once` (highest `ready`, first in filter order), `avfilter_graph_request_oldest` with the sink age heap, abuffer and abuffersink |
| `amix.ts`, `amerge.ts`, `join.ts`, `asplit.ts`, `acrossfade.ts` | The five filters' `activate` callbacks and helpers ([acrossfade](acrossfade.md)) |
| `sidechain.ts`, `asendcmd.ts` | sidechaincompress/sidechaingate `activate` and `process_command` over the shared compressor/gate kernels of `src/audio/dynamics.ts` ([sidechaincompress](sidechaincompress.md), [sidechaingate](sidechaingate.md)); asendcmd parsing and `filter_frame`, with `avfilter_graph_send_command` in `graph.ts` |
| `convert.ts` | `auto_aresample_N` restricted to sample format changes (scalar swresample conversion; 64-bit integer formulas of `audioconvert.c`) |
| `graph.ts` | Parsing (shared `parseFilterTopology`), graph construction in `configure_filtergraph` order, negotiation, and the filter thread loop |
| `options.ts`, `layout.ts`, `formats.ts`, `frame.ts`, `fifo.ts`, `fma.ts` | AVOption rules, native channel layouts, sample format scores, frames, `AVAudioFifo`, single-rounding multiply-add |
| `packages/avformat/src/complex-audio.ts` | CLI: option validation, input pad binding, output mapping, WAV/raw PCM/FLAC decoding, encoding and muxing |
| `packages/containers/src/framemd5.ts` | Single-stream framemd5 writer (framehash v2 header) |

## Filters and options

Positional values fill the options in declaration order until a `key=value` appears. Integer options take decimal integers or their named constants; float options decimal constants; booleans the `set_string_bool` names or 0/1. Out-of-range values, unknown keys and `enable` (none of the four has timeline support) are refused like Native; expressions are refused as unimplemented.

| Filter | Options | Notes |
|---|---|---|
| `amix` | `inputs` [1,32767]=2, `duration` longest/shortest/first, `dropout_transition` float [0,INT_MAX]=2, `weights` string="1 1", `normalize` bool=1 | `parse_weights` (`av_strtod` tokens separated by any one character, the last weight repeats; SI/dB/B postfixes, hexadecimal, inf/nan refused). Mixing format flt/fltp/dbl/dblp; `calculate_scales` in float32; `vector_fmac_scalar`/`vector_dmac_scalar` as one rounding (fused on the reference). Frame sizes follow the first input's frames while it is live. `process_command` (runtime weights) is not implemented. |
| `amerge` | `inputs` [1,64]=2, `layout_mode` legacy | Legacy layout: disjoint input masks concatenate in native order (route table); overlaps fall back to the default layout of the channel count, or the low-bit mask when none exists. Packed u8/s16/s32/flt/dbl. `reset`/`normal` are refused. |
| `join` | `inputs`=2, `channel_layout`=stereo, `map` | `map` entries `in.ch-OUT` with a decimal channel index or channel name; unmapped outputs take a matching channel name, then any unused channel (inputs without channel order are skipped). Planar output referencing the input planes. Layouts: channel_layout_map names, native-order `+` lists, masks, `<n>c`. |
| `asplit` | `outputs`=2 | Each output receives every frame. |
| `acrossfade` | `inputs`/`n`=2, `nb_samples`/`ns` [1,INT32_MAX/10]=44100, `duration`/`d` [0,60 s]=0, `overlap`/`o` bool=1, `curve1`/`c1`, `curve2`/`c2` (names or numbers)=tri | Format list s16/s16p/s32/s32p/flt/fltp/dbl/dblp shared by every pad. The 9.0.2 `activate`: each clip passes through but its last `nb_samples`, then a crossfade (`fmadd(s0, gain0, s1*gain1)`) or, with `overlap=0`, a fade-out then a fade-in. Curves nofade/tri/ipar/qua/cub/squ/par/desi/quat; libm curves are refused. See [acrossfade](acrossfade.md). |
| `sidechaincompress`, `sidechaingate` | The 12 options of the shared acompressor/agate classes (plain decimals, unit constants) | Two inputs (`main`, `sidechain`); `dbl` shared by every pad, the sidechain keeps its own channel count and the output takes the main layout; FIFO-buffered runs of `min(main, sidechain)` samples, EOF on either pad ends the output. `process_command` through asendcmd. See [sidechaincompress](sidechaincompress.md), [sidechaingate](sidechaingate.md). |
| `asendcmd` | `commands`/`c` | Any format, pass-through; commands to parsed filters by instance name, filter name or `all`. Command files and `[expr]` commands are refused. |

## Negotiation

The graph is built like `configure_filtergraph`: parsed filters (`Parsed_<name>_<n>`) in parse order, one `abuffer` per open input pad, then `abuffersink` and `format_out` (aformat with the encoder's sample format) per open output pad. `query_formats` runs in rounds: amerge defers while an input layout is unknown, links are merged in filter order, an unmergeable link gets `auto_aresample_N` (numbered per round and appended to the filter list), and the generic-layout merge side effect of `merge_channel_layouts_internal` is kept. `reduce_formats`, `swap_sample_fmts` and `pick_formats` then choose each link's sample format (for example `s16` inputs mix in `flt`; a `pcm_f64le` output or an earlier `dbl` input mixes in `dbl`; `join` of a `dbl` input picks `s64p`, as Native does).

Converters only change the sample format. Sample rate differences and channel layout remixing (which Native also handles by auto-inserted `aresample`) are refused before any output: `amix`/`asplit`/`acrossfade` inputs must share their layout, every multi-input filter's inputs must share their rate. A float-to-integer conversion anywhere in the graph requires `-cpuflags 0`, as on the linear path.

## Scheduling

`run()` follows the ffmpeg filter thread: before configuration it reads the first frame of each input in order (frames are queued), configures, pushes the queued frames without `AV_BUFFERSRC_FLAG_PUSH`, then the current one with it; afterwards `read_frames` reaps every sink (`AV_BUFFERSINK_FLAG_NO_REQUEST`) and calls `avfilter_graph_request_oldest`; `EAGAIN` selects the input whose abuffer has the most failed requests (`choose_input`). Where Native would take "any" queued frame (after a sink produced one), Edge reads nothing and runs `read_frames` again, which deterministically ends at the input the graph requested.

Native's bytes therefore match whenever they do not depend on thread arrival order. Observed order-dependent cases (repeated Native runs differ, recorded in [the known difference](../../compat/known-differences/audio-graph-arrival-order.json)): `amix` under `duration=longest` after its first input ends (frame sizes, and the samples during a dropout ramp), `join` when a middle input is the shortest (Native may drop the last partial frame), and `amerge` frame sizes when frames arrive before the graph is configured. With `dropout_transition=0` the `amix` samples in that region are fixed and match.

## CLI scope

- Inputs: WAV, FLAC (with the configured FLAC module; native decoder frames) and raw PCM (`-f <pcm> -ar -ac`, `-guess_layout_max`). Input time options, frame limits and other formats are refused.
- Input pads: labels `[N]`, `[N:a]`, `[N:0]`, `[N:a:0]`; unlabeled pads take the first input file not yet used. One input may feed several pads (each reads the file independently).
- Outputs: one graph output per file, `-map "[label]"`; unlabeled graph outputs go to the first output file. Codecs: the PCM encoders; formats: the registered PCM muxers (WAV, raw, framecrc, ...) and `framemd5`. `-c copy`, output time options and other options are refused. WAV/raw packets are restamped from zero (their headers and payloads carry no timestamps); framecrc/framemd5 rows use the filter timestamps.
- A planning pass runs the whole graph first, so refusals and the exact sample counts WAV headers need precede every output; the outputs are then written concurrently. Publication across several outputs is not atomic.

## Programmatic API

```ts
import {compileAudioFilterComplex} from '@edge-ffmpeg/avfilter';
const graph = compileAudioFilterComplex('[0][1]amerge[m]');
const plan = graph.plan(
  [{format: 's16', sampleRate: 44100, layout: {channels: 1, mask: 4n}}, {format: 's16', sampleRate: 44100, layout: {channels: 2, mask: 3n}}],
  [{format: 's16'}]);
await plan.run([sourceA, sourceB], (output, frame) => { /* frame === null at EOF */ }, {maxFrameBytes, maxResidentBytes, maxSteps, signal});
```

Sources return graph frames (`{format, channels, sampleRate, samples, planes, pts}` with pts in 1/sampleRate) and `null` at EOF; they are closed when the run ends or an input stops being read. Each run starts from fresh state. `maxFrameBytes` bounds every frame, `maxResidentBytes` the queued link frames plus amix FIFOs, `maxSteps` the activations; cancellation is checked per activation and inside sample loops.

## Evidence

- `tests/unit/audio-multi-input.test.ts`: option parsing, weights, layouts and join/amerge routing against naive restatements; single-rounding multiply-add against the exact integer model; amix mixing (constant scales and a dropout ramp) against an independent restatement; 64-bit conversions; negotiation including the deferred amerge round; refusals, budgets, cancellation and source closing; the framemd5 writer.
- `tests/unit/acrossfade.test.ts` and `tests/differential/acrossfade.test.ts`: see [acrossfade](acrossfade.md).
- `tests/unit/sidechain-dynamics.test.ts` and `tests/differential/sidechain-dynamics.test.ts`: see [sidechaincompress](sidechaincompress.md#evidence).
- `tests/differential/audio-multi-input.test.ts`: byte comparisons with the pinned reference on the CLI path (amix over every sample format, durations, weights, normalize and dropout settings, 2-4 inputs; amerge and join layouts, maps and formats; asplit to several output files; composed graphs; raw PCM and FLAC inputs; WAV, raw, framecrc and framemd5 outputs), on the programmatic path (framemd5 rows), and refusal parity (Native status where Native also rejects).

Native evidence is the macOS arm64 pinned reference at test time. No workerd, production Cloudflare or cross-platform certification evidence.
