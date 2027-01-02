# Video filter registry

Every video filter path is built from one descriptor per operator. A descriptor holds its parsers, its negotiable formats, its geometry, its plan-time validation, its frame functions, its registry examples and one support flag per execution path. The parsers, the three format negotiators, the planners, the five executors, the actor and timed-executor allowlists and the graph clock all read the descriptor. None of them branch on operator names.

Adding an operator takes one new module, one import line and one array line in `registry.ts`. Other changes are needed only when the operator needs a new runtime service (see [Limits](#limits)).

This is a structural refactor. Accepted syntax, outputs, error classes and messages, ordering, resource accounting and public exports are unchanged, apart from the corrections listed in [Intentional corrections](#intentional-corrections).

## Layout

| File | Role |
|---|---|
| `packages/avfilter/src/video-ops/descriptor.ts` | The `VideoOperatorDescriptor` contract and its supporting types: `VideoExecutionPath`, `VideoOperatorRole`, the role step contracts (`VideoJoinStep`, `VideoRetimeStep`) and `ActorFrameContext`. Also `VideoFilterParseError`, `defineVideoOperator` and `singlePad`. |
| `packages/avfilter/src/video-ops/formats.ts` | The single negotiation table: `negotiationOrder`, the pixel-format traits, loss scoring, `chooseFormat` and the union-find merge. The linear, frame-graph and timed negotiators used to keep three copies of it. |
| `packages/avfilter/src/video-ops/<name>.ts` | One descriptor per operator: `null`, `format`, `scale`, `hflip`, `vflip`, `transpose`, `negate`, `split`, `nullsink`, `hstack`, `vstack`, `crop`, `setsar`, `setdar`, `setpts`, `trim`, `pad`, `select`, `fade`, `fps`, `tpad`, `unsharp` and the later operators. |
| `packages/avfilter/src/video-ops/options.ts`, `stack-options.ts`, `aspect-options.ts` | Option parsers shared by several descriptors: `bareStep` for option-free filters, `timelinePads` for the activation `enable=` timeline, `filterBoolean`, hstack/vstack, and setsar/setdar. |
| `packages/avfilter/src/video-ops/registry.ts` | `videoOperators` (one import line and one array line per operator), `videoOperator`, `supportsVideoPath`, `requireVideoPath` and `validateVideoOperator`. |
| `packages/avfilter/NOTICE-VIDEO-OPS` | Provenance of the code that moved into `video-ops/`. Each later operator adds its own `packages/avfilter/NOTICE-<NAME>`. |
| `packages/avfilter/src/index.ts` | The public barrel. It still exports every earlier name and type, and adds the registry functions and descriptor types. |
| `tests/unit/video-operator-registry.test.ts` | The registry test. It derives everything from the registrations, so adding an operator needs no edit to it (see [Registry test](#registry-test)). |

Pixel kernels stay in their existing modules (`video-flip.ts`, `video-transpose.ts`, `video-negate.ts`, `video-stack.ts`), and so do the runtime services `activation/crop.ts`, `activation/dynamic-scale.ts` and `setpts/state.ts`. Descriptors import them. The kernels are public API, and tests import them directly.

The step types come from the registry. `StaticVideoStep` is the union of every descriptor's scoped-parser step, and `TimedVideoStep` is the union of every activation-parser step. `ParsedVideoStep`, the frame-graph `GraphVideoStep` and the activation `GraphVideoStep` (exported as `TimedVideoGraphStep`) are built from these unions, so registering a descriptor extends them. `VideoFilterStage.operation` is typed as `VideoOperatorName`.

## Execution paths

| Path | Entry points | Parser | Unknown name | Registered but not flagged |
|---|---|---|---|---|
| `linear` | `compileVideoFilterChain`: simple `-vf` for rawvideo and for H.264/MP4 framecrc | `parseVideoFilterToken`, which only accepts operators flagged `linear` | `VideoFilterError: Unsupported video filter` | The parser raises the same message. The compile step checks the flag again (`Video filter <name> is not implemented for linear chains`). |
| `graph` | `compileVideoFilterGraph`, `compileMultiInputVideoFilterGraph`, the frame-graph `negotiateVideoTopology`, the avformat complex-video planner and `videoGraphClocks` | frame-graph `resolveVideoFilter`: any operator with a scoped `parse` | `Unsupported video filter` | `Unsupported video filter` if the operator has no scoped parser. Otherwise `Video filter <name> is not implemented for graph execution`. |
| `stream` | `createReplayVideoExecution`: the multi-input CLI | the frame-graph parser, plus a `stream` flag check after the `graph` check | `Unsupported video filter` | As for `graph`, then `Video filter <name> is not implemented for stream execution` |
| `actor` | `createFrameActors`, `createActorMultiInputDriver`, and the `activation`, `read-frames`, `queued`, `scheduled` and default `producer` schedulers of `createTimedVideoBackend` | activation `resolveVideoFilter`: `parseTimed`, falling back to `parse` | `Unsupported video filter` | `Actor operators not implemented` |
| `timed` | avformat `createTimedGraphExecution`: the spool DAG executor behind the timed backend's `pull` scheduler | the plan from `planTimedVideoGraph` | `Unsupported video filter` from the planner. A forged plan gets `Timed executor operator remains unimplemented: <name>`. | `Actor operators not implemented` from the planner when the operator is flagged for neither `actor` nor `timed`. Otherwise the executor raises `Timed executor operator remains unimplemented: <name>`. |

`planTimedVideoGraph` plans for both the `actor` and the `timed` paths, and each executor then checks its own flag. Every executor resolves its descriptors once, before planning or I/O. A step whose descriptor does not flag the executor's path is rejected; it is never passed through unchanged.

## Support matrix

| Operator | Role | linear | graph | stream | actor | timed |
|---|---|---|---|---|---|---|
| null | identity | yes | yes | yes | yes | yes |
| format | identity | yes | yes | yes | yes | yes |
| scale | resize | yes | yes | yes | yes (`eval`, expressions) | yes (constant sizes) |
| hflip, vflip | frame | yes | yes | yes | yes (`enable=`) | yes |
| transpose | frame | yes | yes | yes | yes | yes |
| negate | frame | yes | yes | yes | yes | yes |
| split | fanout | – | yes | yes | yes | yes |
| nullsink | sink | – | yes | yes | yes | yes |
| hstack, vstack | join | – | yes | yes | yes | yes |
| psnr, ssim | join (`framesync`, `joinInstance`) | – | yes | yes | yes | yes |
| crop | frame (`instance` on timed, `actorFrame` on actor, `geometryCommands` on actor only) | yes | yes | yes | yes | yes |
| setsar, setdar | frame | – | – | – | yes | – |
| setpts | retime | – | – | – | yes | yes |
| trim | select | – | – | – | yes | yes |
| pad | frame (`chainOnly`) | – | – | – | yes | yes |
| select | select (`refusesCommands`) | – | – | – | yes | yes |
| fade | frame (`instance`, `chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| fps | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| tpad | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| reverse, loop | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| yadif | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| bwdif | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| separatefields, weave, doubleweave, telecine, fieldorder, setfield, setparams | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| fieldmatch, decimate, detelecine | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| zoompan | rate (`chainOnly`, `refusesCommands`, `geometry`) | – | – | – | yes | yes |
| unsharp | frame (`refusesCommands`) | yes | yes | yes | yes | yes |
| sobel, prewitt, roberts, scharr, kirsch | frame (`refusesCommands`) | yes | yes | yes | yes | yes |
| gblur, convolution | frame (`refusesCommands`) | yes | yes | yes | yes | yes |
| geq | frame (`instance`, `refusesCommands`) | yes | yes | yes | yes | yes |
| median | frame (`refusesCommands`, `timeline`) | yes | yes | yes | yes (`enable=` on the activation and producer schedulers) | yes |
| hue | frame (`refusesCommands`, `timeline`) | yes | yes | yes | yes (`enable=` on the activation and producer schedulers) | yes |
| drawbox, drawgrid | frame (`refusesCommands`, `timeline`) | yes | yes | yes | yes (`enable=` on the activation and producer schedulers) | yes |
| xfade | transition (`refusesCommands`) | – | – | – | yes | yes |
| blend | join (`refusesCommands`) | – | yes | yes | yes | yes |
| tblend | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |
| blackdetect, freezedetect, scdet | rate (`chainOnly`, `refusesCommands`, `reportsFrames`; blackdetect `uninitLog`) | – | – | – | yes | yes |
| rotate | frame (`instance`, `refusesCommands`) | yes | yes | yes | yes | yes |
| chromakey, hsvkey, lumakey, despill | frame (`refusesCommands`, `timeline`) | yes | yes | yes | yes (`enable=` on the activation and producer schedulers) | yes |
| alphaextract | frame (`outputFormats`, `refusesCommands`) | yes | yes | yes | yes | yes |
| alphamerge | join (`refusesCommands`) | – | yes | yes | yes | yes |
| extractplanes | frame (`dynamicOutputFormats`, `padFrame`, `refusesCommands`) | yes (one plane) | yes | yes | yes | yes |
| mergeplanes | join (`outputFormats`, `refusesCommands`) | – | yes | yes | yes | yes |
| noise, vignette | frame (`instance`, `refusesCommands`) | yes | yes | yes | yes | yes |
| deband | frame (`refusesCommands`) | yes | yes | yes | yes | yes |
| edgedetect | frame (`refusesCommands`) | yes | yes | yes | yes | yes |
| normalize | frame (`instance`, `refusesCommands`) | – | – | – | yes | yes |
| amplify | rate (`chainOnly`, `refusesCommands`) | – | – | – | yes | yes |

These flags reproduce the former name allowlists exactly, and the registry test pins them. The one documented change is crop, flagged on all five paths by the crop extension ([crop.md](crop.md)); its `legacy` line in the registry test moved from `['actor']` to every path. The timed executor still refuses inline `enable=` and expression-sized `scale` before it checks flags (`Inline dynamic filter expressions currently require activation execution`). Operators added in later waves get their rows here when the coordinator merges them; operator branches do not edit this table.

## Roles

A path never infers behaviour from a name. It maps the descriptor's role to one branch:

| Role | linear | graph / stream | actor | timed |
|---|---|---|---|---|
| `identity` | negotiation only, no stage | input forwarded | 1:1 filter callback, frame unchanged | input forwarded |
| `fanout` | not allowed | input forwarded to every output | split callback | spool readers per output |
| `sink` | not allowed | no output | nullsink callback | drained |
| `resize` | resize stage (`geometry`) | converter (`geometry`) | dynamic scale | converter |
| `frame` | operation stage (`frame`, `bypass`, `validate`, `stageFields`) | `frame` unless `bypass` | `actorFrame`, else `instance`, else `frame` unless `bypass` | `instance`, else `frame` unless `bypass` |
| `join` | not allowed | timestamp sync, then `combine`; with `framesync`, the framesync-core port and the node's `joinInstance` | sync engine, then `combine`; with `framesync`, the framesync-core port and one `joinInstance` per node | timed synchronization, then `combine`; with `framesync`, the framesync-core port and one `joinInstance` per node |
| `retime` | not allowed | not allowed | PTS transform (`VideoRetimeStep`) | setpts stream |
| `select` | not allowed | not allowed | `selector` decision per consumed frame, given the timestamp and the frame information (`intraFrameInfo`: key, picture type, interlacing, size); the end decision closes the input and sets the output EOF status to that frame's timestamp | the same decisions on the pull stream; the end decision returns the input stream and yields an `eof` end with that timestamp |
| `transition` | not allowed | not allowed | `transition` instance per node, built with the output clock and the negotiated shape; one `activate(ports, wanted)` per activation over both input links (peek, consume, acknowledge, close), whose outcome forwards a frame with a new pts, blends a pair, sets the output status, requests one input or re-schedules the node; a closed output closes both inputs | the same instance per opened stream, driven with an always-wanting output: each request pulls one event from that input, and an input the instance closes stops being read |
| `rate` | not allowed | not allowed | `rateConverter` per node, built with the input link clock: frames are pushed while fewer than two are buffered, one output (repeated or next frame, restamped in the output clock with duration 1) per activation, and the acknowledged input status flushes the buffer and sets the output status to the converter's next timestamp; a closed output closes the input | the same converter per opened stream on the pull stream: outputs are yielded lazily, and the input end flushes the buffer and yields an end with the converter's next timestamp |

## Descriptor contract

| Member | Used by | When omitted |
|---|---|---|
| `name`, `role`, `paths` | everything | required |
| `examples` | the registry test, which runs each example on every flagged path and checks the rejection on every other path. Each example is a filtergraph fragment whose first filter takes the only input and whose last filter gives the only output, valid on an 8x8 gray source. | required, at least one |
| `parse(token)` | the linear parser, the frame-graph resolver and the activation fallback. Returns `FilterPads` with a frozen configuration. | no scoped syntax |
| `parseTimed(token)` | the activation resolver (`enable=`, expressions, crop/aspect/setpts options) | `parse` |
| `formats(step)` | all three negotiators. It returns the candidates shared by every pad, in preference order: a non-empty, duplicate-free list of `negotiationOrder` entries. It may depend on the step. | every negotiable format |
| `geometry(step, inputs)` | linear stage size, frame-graph negotiation and timed negotiation, always with the negotiated input shapes (format, width, height). Size-dependent refusals throw here. On the linear path they are wrapped in `VideoFilterError`. | input size |
| `timedGeometry(step, context)` | timed negotiation: the size, the sample aspect ratio and an optional replacement step (setdar stores the frame aspect it resolved; pad stores its configured link). `context.upstream` names the nodes feeding input 0, nearest first, up to the source. The timed executor passes the replacement step to `frame` for `frame` roles, as the actors do. | `geometry`, keeping the input aspect |
| `validate(format, step)` | linear plan (wrapped in `VideoFilterError`), frame-graph accounting and timed negotiation, so every path, with the negotiated input format. On the timed negotiator a `VideoFilterParseError` it throws for a format without storage here is reported before the generic `negotiates <format>, which is not implemented` error (pad, fade). | no check |
| `bypass(step, width, height)` | every frame path (transpose `passthrough`) | never bypassed |
| `frame(frame, step, options)` | linear, graph, stream, timed, and actor when there is no `actorFrame`. It must return owned tight planes within `options.maxFrameBytes`, observe `options.signal`, and repeat any size check made in `geometry`. | – |
| `combine(frames, step, options)` | join roles. An input is `null` when the join's synchronization profile runs the event without it (EXT_NULL). | – |
| `joinSync(step, inputs)` | every join executor (graph batch clock, stream `synchronizeFrames`, actor `createTimedSynchronizationStep`, timed `createTimedSynchronization`) and the three clock planners: per-input framesync `sync`/`before`/`after` and the output clock (`sync`: framesync time base; `first`: the first input's time base and frame rate, event pts rescaled with `av_rescale_q`, frame duration kept). A `first` profile may carry `refuseSyncTimeBase`: `checkJoinClock` then refuses, in every executor and clock planner, input time bases whose framesync time base differs from the first input's (vf_blend). | vf_stack's profile: every input sync 1, EXT_STOP before, EXT_STOP after with `shortest`, else EXT_INFINITY; clock `sync` |
| `inputFormats(step, pad)` | the frame-graph and timed negotiators: a separate candidate list for join input pad `pad` ≥ 1 (vf_overlay's overlay pad); pad 0 shares `formats()` with the output. | every pad shares `formats()` |
| `outputFormats(step)` | all three negotiators: role `frame` or `join` (vf_mergeplanes' `format`), the output pad's own candidate list when native `query_formats` gives it one (vf_extractplanes' `alphaextract`: every alpha-capable input, a gray output). `formats()` then lists the input pad, and the linear planner passes `validate` the negotiated input format. | the output shares `formats()` |
| `dynamicOutputFormats(step, candidates)` | all three negotiators: role `frame`, replacing `outputFormats` for a `query_formats` that reads the formats its input's source offers and returns EAGAIN while they disagree (vf_extractplanes). The node's input and output links stay unmerged until it answers; after an EAGAIN its input link merges and it is asked again with the merged list; a node that never answers fails with Native's `could not choose their formats` (exit 251). | a static output list |
| `padGeometry(step, inputs, pad)` / `padFrame(frame, step, pad, options)` | role `frame` with several output pads (vf_extractplanes): the size and frame of output pad `pad` (`geometry` and `frame` give pad 0, which the linear path runs). The frame graph keeps one value per pad, replay opens one flow per pad, the timed executor spools the input and maps each pad, the actors port the multi-output `activate`. | one output pad |
| `frameSyncLayout(step)` | every join executor (psnr, ssim), a separate synchronization model from `joinSync` and from `framesync`/`primaryClock`/`joinInstance`: the configured per-input framesync layout (sync level, EXT_STOP/EXT_NULL/EXT_INFINITY before and after, `ts_sync_mode`), run by `framesync-core.ts`, a literal port of `framesync.c`. The output link takes the framesync time base, the main input's frame rate and the main frame's duration (psnr, ssim `config_output`). Needs `syncInstance` and no `combine`, `joinInstance`, `framesync`, `primaryClock`, `joinSync` or `padFormats`. | the other join models |
| `syncInstance(step, context)` | with `frameSyncLayout`: one stateful instance per node and execution (graph plan, replay flow, actor node, timed node): `combine(values, options)` takes the framesync values (null where an input has no frame) and `finish()` runs Native uninit (summary logs) however the node ends. `context.report` carries `VideoFilterReport` (`log`, `openStats`); the replay executor refuses a node whose output is replayed for several outputs. | – |
| `outputFiles(step)` | command planners, which validate the paths, refuse collisions with inputs and outputs and publish the files (overwrite, as `fopen(path, "w")`) after the graph finished; `'-'` becomes `filter-stdout` diagnostics | none |
| `inputFiles(token)` | command layers (`createMediaBackend`, `createTimedVideoBackend`): the files the operator opens at init (vf_lut3d.c `file=`), read lexically from its option string because `parse` needs their content. The command layer loads each absolute virtual path from the VFS before any planning and installs them with `withVideoFilterFiles`; `videoFilterFile(path)` serves them to the parser, refusing names nobody loaded ([lut3d.md](lut3d.md)). | no input files |
| `stageFields(step)` | extra public fields of `VideoFilterStage` (transpose `direction`, negate `negate`) | none |
| `instance(step, timeBase)` | the activation actors (one per node, built with its input link time base) and the timed executor (one per opened stream), which call its `frame(frame, options)` instead of `frame` and `bypass`. It holds constant per-instance state such as fade's frame counter and latched start, and reports `stateBytes`. Allowed only with role `frame`. A descriptor with `instance` flags only the `actor` and `timed` paths, or also provides `frame`, which the stateless scoped paths run (crop). The actors prefer `actorFrame` when both are present. | `frame` and `bypass` |
| `actorFrame(frame, step, context)` | the activation callback, with node services: the consumed event, the configured output, the current link geometries, timeline re-evaluation and crop state | `frame` and `bypass` |
| `timeline` | the activation `enable=` timeline accepts commands | `false` |
| `geometryCommands` | the activation `w`/`h`/`x`/`y` commands. `resize` nodes use dynamic scale and other nodes use crop state. | `false` |
| `stripsFrameRate(step)` | the timed planner and actor clocks (setpts `strip_fps`) | `false` |
| `stateful(step)` | `planTimedVideoGraph().statefulNodes` | `false`; `enable=` always marks the node |
| `refusesCommands` | the activation command API, which throws `<name> runtime commands are not implemented` for any non-`ping` command addressed to the operator (select) | `false` |
| `rateClock(step, inputClock, instance)` | the timed planner and the actor clocks: the output link clock of a `rate` node (fps `config_props`). Configuration failures throw `VideoFilterParseError` with Native's message; the clock may be invalid (a zero, negative or infinite rate), which the planner reports with the encoder's EINVAL when it reaches an output and refuses before another `rate` node. | – |
| `rateConverter(step, inputClock, options)` | the activation actors (one per node) and the timed executor (one per opened stream). It returns `outputClock`, `stateBytes`, `retainedFrames`, `push(frame, pts)` and `end(statusPts)`, whose outputs are yielded lazily and reference the pushed frames, and `dispose()`. `options` accounts payload bytes, releases frames it stops holding, observes an abort signal, bounds the state (`maxStateBytes`: the timed executor passes `min(maxStateBytes, maxSyncResidentBytes)`, the actors `maxRetainedFrameBytes`), reads each frame's `duration` (reverse, loop, yadif, bwdif), its `interlaced` flag (yadif, bwdif, fieldorder, telecine) and its `topFieldFirst` flag (separatefields, fieldorder, telecine), the pixel `arithmetic` and the expression `numericProfile` (zoompan, which also reads `video` and the negotiated output link `geometry` to generate frames from its input); an output's `interlaced`/`topFieldFirst`, when present, replace the outgoing frame's flags (a generated frame has neither otherwise). Outputs may also be generated frames and carry a `duration` (absent is 1, `null` keeps the pushed frame's own), a pushed frame's output may carry `metadata` entries set on the outgoing frame after its own (the detection filters' `av_dict_set`), `options.report` is the graph's `VideoFilterReport` for filter log lines (blackdetect, freezedetect, scdet), and an optional `activate(port, wanted)` runs one Native `activate` call with the output's `frame_wanted` state, which the actors then use instead of `push` and `end` (tpad). `options.event(frame)` gives the frame event a held frame carries, for converters that compute frames from their input (amplify); both executors pass it. Allowed only with role `rate`. | – |
| `transitionClock(step, inputClocks, instance, numericProfile)` | the timed planner: the output clock of a `transition` node from both input clocks (xfade `config_output`: equal time bases and frame rates, a known rate). Failures throw `VideoFilterParseError` with Native's message. Allowed only with role `transition`. | – |
| `transition(step, clock, shape, ptsOf)` | the activation actors (one per node) and the timed executor (one per opened stream): an instance with `activate(ports, wanted)` and `blend(a, b, progress, options)`. Allowed only with role `transition`. | – |
| `unbounded(step)` | `planTimedCommand`, which refuses the command unless every output has a `-frames`, `-t` or `-to` bound (tpad `stop=-1`). Allowed only with role `rate`. | `false` |
| `generates(step)` | the timed command, which refuses the command before output when an input decodes no frame (tpad add mode). Allowed only with role `rate`. | `false` |
| `padFormats(step)` | the frame-graph negotiator: one format group per pad instead of the shared `formats()` group; a `pal8` output listed here is carried as indexed frames. Role join only (paletteuse). | `formats()` |
| `framesync` | the graph and stream join executors: framesync.c input parameters (`sync`, `before`, `after`) run by `framesyncFrames`, with the first input fetched as `ff_framesync_dualinput_get` does. Role join only. | the all-input sync=1 engine (`synchronizeFrames`) |
| `primaryClock` | join clocks (stream flows, `videoGraphClocks`, batch pts): the output keeps the first input's time base, frame rate and durations. Role join only. | the synchronization time base, unknown durations |
| `joinInstance(step)` | the graph plan (one per node) and each stream traversal: a stateful combiner replacing `combine`. Role join only. | `combine` |
| `uninitLog` | `planTimedVideoGraph`, which refuses a graph with two operators that log at uninit (blackdetect's open interval), since `avfilter_graph_free`'s order (instance 0, then the highest index down) is not reproduced. | `false` |
| `reportsFrames` | `planTimedCommand`, which refuses an output `-frames`, `-t` or `-to` bound when the graph holds an operator that logs about every frame it receives: past the bound Native's filter still receives frames, depending on its scheduling. | `false` |
| `unboundedOption` | the `unbounded` refusal message, naming the option that loops or pads without end (loop `loop=-1`). Requires `unbounded`. | `'stop=-1'` |
| `buffersInput(step)` | the timed command, which refuses before output an operator that holds every frame until its input ends (reverse) when the decoded frames reaching it are known exactly and cannot fit `maxSyncResidentBytes`. Allowed only with role `rate`. | `false` |
| `upstreamStep(step, upstream, input)` | the timed negotiator (`negotiateVideoTopology`), after geometry: the configuration completed from the chain feeding input 0, nearest first (`{name, step, automatic, converts}`), and the negotiated input shape; refusals throw `VideoFilterParseError` before output. fieldorder derives the frame's writability (in place or copied), and the field filters, select, yadif and bwdif check that frame flags reach them as Native sets them. | the parsed step |
| `downstreamCheck(step, downstream)` | the timed negotiator, after `upstreamStep`: the chain fed by output 0, nearest first, up to the `sink` pseudo node, with the same node fields; refusals throw `VideoFilterParseError` before output. detelecine refuses consumers that may read its reused output buffers after Native overwrites them. | nothing |
| `colorProperties(step)` | the timed negotiator: the frame colour properties the operator sets (setparams), which frames here do not carry, so any converting `scale` node downstream (explicit, inserted or from `-pix_fmt`) is refused, and so is any downstream operator whose `readsColorProperties` names one of them. | `[]` |
| `readsColorProperties` | the timed negotiator: the frame colour properties the operator reads (blackdetect `range`, palettegen `colorTrc`, psnr/ssim/alphamerge `range`, overlay `alphaMode`); it is refused downstream of an operator whose `colorProperties` sets one. | none |
| `chainOnly` | `createTimedVideoBackend`, which refuses the operator in graphs with several inputs, outputs, split or join filters, and `createMediaBackend`, which refuses it on every path before any input opens (pad). `select` operators always behave this way. Allowed only with the `actor` and `timed` paths. | `false` |

## Registry validation

`registry.ts` validates every descriptor when the module loads. A violation throws `Invalid video operator descriptor <name>: <reason>`. A bad descriptor therefore makes every import of `@edge-ffmpeg/avfilter` fail, and every test with it. The rules are:

- **Names.** A name matches `[A-Za-z0-9_]{1,64}`, is unique, and is not one of the timed planner's pseudo nodes (`source`, `sink`; the input `-ss`/`-t`/`-to` stage is `#ptsfloor`, which the name pattern already excludes). Lookups use a `Map`, so `constructor` or `__proto__` never resolve to an operator.
- **Paths.** The paths are distinct members of `videoExecutionPaths` and allowed for the role (see [Roles](#roles)).
- **Parsers.** Scoped paths need `parse`; `actor` and `timed` need `parseTimed` or `parse`.
- **Role members.**
  - A `frame` flag needs `frame`, or `instance` on `actor` and `timed`, or `actorFrame` on `actor` only.
  - `instance` on a scoped path needs `frame` too.
  - A `join` needs `geometry` and `combine` or `joinInstance`, or `frameSyncLayout` with `syncInstance` (and then no `combine`, `joinInstance`, `framesync`, `primaryClock`, `joinSync` or `padFormats`).
  - A `resize` needs `geometry`.
  - A `select` needs `selector`.
  - A `rate` needs `rateClock` and `rateConverter`, and must set `chainOnly` and `refusesCommands`.
  - A `transition` needs `transitionClock`, `transition` and `geometry`, must set `refusesCommands` and must not set `chainOnly`.
- **Stream needs graph.** `stream` also requires `graph`, because replay streams compile with the frame-graph planner.
- **Members outside their role.** These would run on some paths and not on others, so they are rejected:
  - `geometry` and `timedGeometry` need role `resize`, `frame`, `join`, `rate` (palettegen's 16x16 output, zoompan's `s`) or `transition`.
  - `padFormats`, `framesync`, `primaryClock` and `joinInstance` need role `join`.
  - `bypass`, `frame`, `stageFields`, `actorFrame`, `instance`, `dynamicOutputFormats`, `padGeometry` and `padFrame` need role `frame`; `outputFormats` needs role `frame` or `join` and excludes `dynamicOutputFormats`; `padGeometry` and `padFrame` need each other, `frame` and `geometry`, and no `instance`, `actorFrame` or `bypass`; `validate` needs role `frame`, `rate` or `transition`.
  - `combine` needs role `join`.
  - `selector` needs role `select`.
  - `rateClock`, `rateConverter`, `unbounded` and `generates` need role `rate`.
  - `transitionClock` and `transition` need role `transition`.
  - `chainOnly` needs the `actor` or `timed` paths only, and so does `instance` without `frame`.
- **Examples.** `examples` is a non-empty array of non-empty strings.

## Registry test

`tests/unit/video-operator-registry.test.ts` reads `videoOperators` and each descriptor. Adding an operator needs no edit to it:

- **Registration.** Names are unique and compared without regard to order. Each descriptor is frozen, passes `validateVideoOperator`, has examples, and answers `supportsVideoPath` and `requireVideoPath` for every path. A `legacy` table, one line per operator, pins the flags of the fifteen operators that predate the registry; later operators are never added to it.
- **Flagged paths.** Every example runs on every flagged path through that path's public entry point, with two frames from an 8x8 gray source and scalar arithmetic. Each path's output must equal the first flagged path's output: tight rows, format, size and timestamps in seconds. This catches a path that silently passes a step through. The test also checks that `formats(step)` satisfies the contract for every parsed example step.
- **Unflagged paths.** Every registered operator that does not flag a path is rejected on it with the message derived in [Execution paths](#execution-paths). On `linear` the test uses the bare name, `null,<name>` and `<name>,null`; elsewhere it uses the examples. Unknown names (`bogus`, `constructor`, `__proto__`, `source`, `sink`, `ptsfloor`) are rejected on every path. A forged timed plan reaches the timed executor's own check.
- **Helper filters in examples.** In the rejection checks, the expected error must come from the operator under test, so an example may combine it only with filters flagged on every path except `linear`: `null`, `format`, `scale`, `hflip`, `vflip`, `transpose`, `split`, `nullsink`, `hstack` and `vstack`.

Mutating any executor to pass frame operators through, removing the timed negotiator's `validate` call, or making the timed executor check the wrong flag makes this test fail.

## Intentional corrections

1. **Operators the timed planner cannot run.** `planTimedVideoGraph` rejects operators flagged for neither `actor` nor `timed` with `Actor operators not implemented`, before any output is opened. No registered operator is in that state today; `negate` was the last one until it gained the `actor` and `timed` flags. Before the registry, the timed planner had returned a plan for `negate` that no timed executor could run. That plan also negotiated every format, including nv12, because the timed negotiator's private table did not restrict negate.
2. **One format table.** The timed negotiator uses the shared table, so `negate` candidates are restricted there too, as they already were in the linear and frame-graph negotiators.
3. **Validation in the timed negotiator.** The timed negotiator runs `validate` with the negotiated input format, as the linear and frame-graph planners already did. `negate` is the registered operator that reaches it: `negate=components=r` on a format without red is refused there before any output opens, on every path.
4. **No silent pass-through.** Executors and planners reject steps their path does not flag, and the frame-graph negotiator rejects them too. With today's registry, parsing already rejects every such step on the linear, graph and stream paths, so these checks change no observable result. They replace the former silent pass-through of steps that had no branch.

## Evidence

Behaviour preservation was checked beyond the suites with an old-versus-new harness. The harness loads the pre-refactor commit 9fd9ae3 and the refactored tree side by side and compares every result and error:

| Surface | Cases compared |
|---|---|
| The three parsers, over 73 tokens | 219 |
| Linear chains: steps, stages, accounting and output pixels | 1496 |
| Frame graphs: negotiation, accounting, outputs and topology | 495 |
| Timed plans | 460 |
| Activation actor runs | 69 |
| Replay streams | 60 |
| Timed graph executor runs: outputs, terminal events and errors | 168 |

Everything matched except the planned `negate` rejection. The harness was re-run on the final tree with the same counts.

Nine prototype operators were registered in a scratch copy of the final tree. Each was one module plus one import line and one array line, added by a script the way a branch would add them. They covered:

- an identity (`copy`);
- a plane swap (`swapuv`);
- two size changes: a field extraction and a 2x/3x upscale (`field`, `epx`);
- step-dependent formats (`shuffleplanes`);
- a `validate` refusal (`chromashift` on yuva420p);
- a `geometry` refusal that depends on the negotiated format (odd plane heights, as `il` needs);
- a linear/graph/stream-only operator;
- a linear-only operator.

The unchanged registry test passed with them (8 tests), and so did a 5-test probe of refusals and geometry on every path. The typecheck and lint were clean. `validate` and `geometry` refusals surfaced on all five paths, and the three negotiators chose the same formats for step-dependent `formats`.

Three mutations were then made in that copy:

- the replay stream passing `frame` operators through;
- the activation actor passing `frame` operators through;
- the timed executor checking the `actor` flag instead of `timed`.

The unchanged registry test failed on each of them.

The video suites against the pinned native reference are recorded in the validation stage, together with the test contracts.

## Adding a video operator

Each operator owns these files and touches nothing else:

| File | Content |
|---|---|
| `packages/avfilter/src/video-ops/<name>.ts` | the descriptor |
| `packages/avfilter/src/video-<name>.ts` | optional: a large kernel, as `negate` does with `video-negate.ts` |
| `packages/avfilter/NOTICE-<NAME>` | provenance |
| `packages/avfilter/src/video-ops/registry.ts` | **+1 import line, +1 array line** |
| `tests/unit/video-<name>.test.ts` | unit tests |
| `tests/differential/video-<name>.test.ts` | differential tests against `.build/reference/ffmpeg` |
| `docs/contributing/<name>.md` | the operator's documentation |

If your task lists different file names, use those. For example, `copy` uses `video-copy-filter` for its tests and docs and `NOTICE-VIDEO-COPY`, because `video-copy-ts` files already exist. Each operator owns its own `packages/avfilter/NOTICE-<NAME>`. Never append to the shared `NOTICE`.

Do not edit `tests/unit/video-operator-registry.test.ts`, `packages/avfilter/src/index.ts`, the shared `packages/avfilter/NOTICE`, the support matrix above, or the `compat/*.json` and `development-status.md` evidence files.

1. **Write the descriptor.** Declare the step type and export one `<name>Operator`. A geometry-preserving per-frame operator needs `parse`, `formats`, `frame` and `examples`:

   ```ts
   // SPDX-License-Identifier: LGPL-2.1-or-later
   // Adapted from pinned FFmpeg libavfilter/vf_<name>.c. See ../../NOTICE-<NAME>.
   import {filterOptions} from '../video-syntax.js';
   import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
   import {negotiationOrder} from './formats.js';
   export type <Name>Step={readonly name:'<name>';/* parsed options */};
   /** Native query_formats intersected with the negotiation table, in table order. */
   const formats=Object.freeze(negotiationOrder.filter(format=>[/* native list */].includes(format)));
   export const <name>Operator=defineVideoOperator<<Name>Step>({name:'<name>',role:'frame',paths:['linear','graph','stream'],examples:['<name>','<name>=<option>=<value>,hflip'],
    parse(token){
     for(const option of filterOptions(token.options,[/* native shorthand order */])){/* accept each declared option, else: */throw new VideoFilterParseError('Unsupported <name> option');}
     return singlePad(Object.freeze({name:'<name>'}));
    },
    formats:()=>formats,
    frame:(frame,step,options)=>{/* owned tight planes, bounded by options.maxFrameBytes, options.signal checked per row */return frame;}});
   ```

   Then add only the hooks the operator needs:
   - **Option-free filters.** Use `parse:token=>singlePad(bareStep('<name>',token))` from `./options.js`. It refuses every option, including `enable=`.
   - **Identity operators.** Use `role:'identity'` with no `frame` (for example `copy`). Omit `formats` when every table format is accepted.
   - **Formats that depend on options.** `formats(step)` may compute the list from the step, as shuffleplanes does. If no format qualifies, throw from `parse` or `formats` rather than returning an empty list.
   - **Format-dependent refusals.** Put them in `validate(format, step)`, for example chromashift refusing yuva420p. Every path calls it with the negotiated input format.
   - **Size changes and size-dependent refusals.** Put them in `geometry(step,[input])`, for example field, epx, odd heights or width-1 planes. Repeat the check in `frame`, because the actor path can deliver reconfigured frames. With no `timedGeometry`, timed plans keep the input sample aspect ratio. Add `timedGeometry` only when the native filter changes it.
   - **Native semantics.** Keep native option semantics. Reject every unimplemented option, value, `enable=` and runtime command explicitly; never ignore one. Runtime commands are refused automatically unless the descriptor sets `timeline` or `geometryCommands`. Never mirror native reads of uninitialized or out-of-bounds memory; refuse those cases in `geometry` or `validate`.
   - **Examples.** Run on an 8x8 gray source with two frames. Choose options that are valid there, and combine the operator only with the helper filters listed in [Registry test](#registry-test).
2. **Register it.** In `packages/avfilter/src/video-ops/registry.ts`, add `import {<name>Operator} from './<name>.js';` as a new line after the last operator import. Add ` <name>Operator,` as a new line before `] as const);`. Do not reflow other lines. Order does not matter.
3. **Choose the paths from evidence.** Flag a path only when differential tests against `.build/reference/ffmpeg` pass on it:
   - `linear`: `compileVideoFilterChain` and `-vf`.
   - `graph`: `compileVideoFilterGraph` and `-filter_complex`.
   - `stream`: `createReplayVideoExecution`. It requires `graph`.
   - `actor` and `timed`: the timed backend.

   A stateless `frame` operator needs no extra code for `actor` or `timed`: both call `frame`. Use `actorFrame` only for node services (`enable=`, configured padding, crop state or the output aspect). If actor or timed tests are not ready, flag `linear`, `graph` and `stream` only. The registry test then checks the actor and timed rejections automatically.
4. **Record provenance.** Write `packages/avfilter/NOTICE-<NAME>` following `packages/containers/NOTICE-W64`:
   - a title line;
   - which upstream functions the module follows (for example `libavfilter/vf_<name>.c` `filter_frame`, `query_formats`);
   - `Fixed FFmpeg commit:946fcce07b6dcd0331c8cc609192aeff5e1924f8`;
   - the upstream copyright lines and `LGPL-2.1-or-later`;
   - a pointer to `../../LICENSES/LGPL-2.1-or-later.txt`;
   - a sentence saying it is a scoped adaptation.
5. **Test.**
   - **Unit tests:** parsing and refusals, `maxFrameBytes`, malformed strides, `AbortSignal`, and that the input frame is not mutated.
   - **Differential tests:** run native at test time and compare rawvideo and framecrc bytes on every flagged path, using inputs in the operator's own formats. Run any implicit conversion with `-cpuflags 0`. Use structured patterns as well as noise.
   - **Rejection tests:** an explicit test of the rejection on each unflagged path is welcome. The registry test already derives one.
6. **Document it.** Write `docs/contributing/<name>.md`: the syntax, supported and refused forms, formats, paths, the determinism and arithmetic profile, evidence counts, and the scoped test contracts (file, exact test title, scope).
7. **Run the checks:**

   ```sh
   npx vitest run tests/unit/video-<name>.test.ts tests/unit/video-operator-registry.test.ts
   npx vitest run tests/differential/video-<name>.test.ts --maxWorkers=1
   npm run typecheck && npm run lint && npm run boundaries
   ```

## Hooks for the planned operators

Each planned operator fits the contract as one module plus the two registry lines. No other shared file changes.

| Operator | Role | Hooks beyond `parse`, `examples` and `paths` |
|---|---|---|
| copy | identity | none: `bareStep`, no `formats` (every table format), no `frame` |
| swapuv | frame | `formats` (planar YUV in table order), `frame` |
| limiter | frame | `formats`, `frame`. `parse` throws for min > max, before any output. |
| avgblur | frame (`refusesCommands`) | `formats`, `frame`. Radius clamps live in `frame` (config_input's chroma-dimension bounds). |
| bitplanenoise | frame (`refusesCommands`) | `formats`, `frame`. Writes `lavfi.bitplanenoise.<plane>.<bitplane>` metadata; height-1 planes collapse the vertical stride like native, width-1 planes take the defined left-edge vote (native reads out of bounds). |
| monochrome | frame (`refusesCommands`) | `formats`, `frame`. Float options are range-checked as doubles then stored float32; the kernel rounds every C float op to float32. |
| dblur | frame (`refusesCommands`) | `formats`, `frame`. angle/radius are float options like monochrome's; planes is INT; the Deriche IIR rounds every C float op to float32. |
| colorchannelmixer | frame (`refusesCommands`) | `formats`, `frame`. Sixteen DOUBLE gains, INT `pc` with preserve-unit consts, DOUBLE `pa`; the 16×256 LUT and preserve-color path round every C float op to float32. |
| colorbalance | frame (`refusesCommands`) | `formats`, `frame`. Nine FLOAT gains [-1,1] plus BOOL `pl`; the shadows/midtones/highlights ramps and optional HSL preserve round every C float op to float32. |
| colorlevels | frame (`refusesCommands`) | `formats`, `frame`. Sixteen DOUBLE in/out bounds per channel plus INT `preserve` with preserve-unit consts; per-frame lrint level tables with auto min/max scans, float32 level kernel and the shared preserve_color path. |
| colorize | frame (`refusesCommands`) | `formats`, `frame`. Four FLOAT options (hue/saturation/lightness/mix); float32 hsl2rgb/hue2rgb, double rgb2yuv constants, float32 luma lerp and constant chroma fill. |
| selectivecolor | frame (`refusesCommands`) | `formats`, `frame`. INT `correction_method` (absolute/relative) plus nine sscanf-parsed CMYK string ranges; per-pixel range classification, five get_scale variants, float32 comp_adjust and av_clip_uint8 saturation. |
| xfade | transition (`refusesCommands`) | `formats`, `validate` (fadegrays outside GBRP), `geometry` (size mismatch), `transitionClock`, `transition`. Two inputs, Native's activate; 26 of the 58 fixed transitions in the eight-bit planar formats. See [xfade.md](xfade.md). |
| colortemperature | frame (`refusesCommands`) | `formats`, `frame`. Three FLOAT options (temperature/mix/pl); per-frame kelvin2rgb tint, float32 PROCESS with fmadd-modeled lerps and lightness-preserving rescale, packed + GBRP eight-bit kernels. |
| colorspace | frame (`refusesCommands`, `readsColorProperties`) | `formats`, `outputFormats` (the `format=` option), `validate`, `geometry` (odd sizes, yuvj pass-through), `colorPropertyConversion`, `frame`. INT unit options with bool `fast`; lrint'd double coefficient tables with fmadd-modelled products, gamma LUTs, integer yuv2rgb/rgb2yuv/rgb2yuv_fsb/yuv2yuv kernels at 8/10 bits; writes the output colour properties into the frame metadata. |
| extractplanes | frame (`refusesCommands`) | `formats`, `dynamicOutputFormats` (depth-matched gray list, EAGAIN rounds), `validate`, `geometry`/`padGeometry`, `frame`/`padFrame`. One gray output pad per plane; several pads on the graph, stream, actor and timed paths, one on linear chains. See [extractplanes.md](extractplanes.md). |
| mergeplanes | join (`refusesCommands`) | `parse` (input count from the mapping), `formats(step)` (one shared input list), `outputFormats`, `geometry` (config_output checks), `combine`, `joinSync` (sync 1, EXT_STOP, clock `first`). See [mergeplanes.md](mergeplanes.md). |
| colorkey / colorhold | frame (`refusesCommands`) | `formats`, `frame`. COLOR `color` via a full av_parse_color port (hex, 140-name table, `@` alpha) plus FLOAT similarity/blend; binary64 do_colorkey_pixel distance, alpha write (colorkey) or gray hold blend (colorhold) on the four eight-bit packed RGBA layouts. |
| tile | rate (`chainOnly`, `refusesCommands`) | `formats` (ff_draw list), `validate` (draw layouts), `geometry`, `rateClock`, `rateConverter` (default-activate driver `video-legacy-rate.ts`: filter_frame sheets as generated frames, EOF flush then status on request). See [tile.md](tile.md). |
| thumbnail | rate (`chainOnly`, `refusesCommands`) | `formats` (Native query_formats walk), `validate`, `rateClock`, `rateConverter` (holds up to n frames; integer histograms, binary64 selection; EOF best frame then status at once). See [thumbnail.md](thumbnail.md). |
| framestep | rate (`chainOnly`, `refusesCommands`) | `rateClock` (av_div_q frame rate), `rateConverter` (frame_count_out % step, frames forwarded unchanged). See [framestep.md](framestep.md). |
| xstack | join (`refusesCommands`) | `parse` (input count from grid), `formats(step)` (pixdesc filter, or the ff_draw list with fill), `geometry` (config_output layout plus the row-overflow, overlap/coverage and custom-layout fill-format refusals), `combine`; hstack framesync. See [xstack.md](xstack.md). |
| sobel / prewitt / roberts / scharr / kirsch | frame (`refusesCommands`) | `formats`, `geometry` (refuses formats without frame storage), `frame`. INT `planes` plus FLOAT `scale`/`delta`; `setup_3x3` with `avpriv_mirror` borders, cleared planes copied, contracted (aarch64/scalar) or per-operation (x86_64) float32 per the arithmetic profile ([convolution-edges.md](convolution-edges.md)). |
| gblur | frame (`refusesCommands`) | `formats`, `geometry` (refuses formats without frame storage), `frame`. FLOAT `sigma`/`sigmaV` plus INT `steps`/`planes`; binary64 `set_params` stored as float32, row then column recursions (fused `fmadd` on aarch64/scalar, rounded on x86_64), postscale clip and `lrintf` ([gblur.md](gblur.md)). |
| convolution | frame (`refusesCommands`) | `formats`, `geometry` (refuses formats without frame storage and identity planes Native leaves without a filter), `frame`. STRING `0m..3m` (av_strtok + sscanf), FLOAT `rdiv`/`bias`, INT `mode`; square 3x3/5x5/7x7, row and column kernels over the shared `convolution-edges.ts` helpers ([convolution.md](convolution.md)). |
| geq | frame (`instance`, `refusesCommands`) | `parse`/`parseTimed` (init fallbacks, func2 tables, refusals; the scoped parser marks frame-varying expressions), `formats(step)` (the YCbCr or RGB list), `timedGeometry` (profile), `frame` (stateless) and `instance` (per-slice-job expressions persisting across frames with N and T). Bilinear `getpix` contracted on darwin-arm64, summed-area integrals, fcvtzs store ([geq.md](geq.md)). |
| lut / lutyuv / lutrgb | frame (`refusesCommands`) | `formats`, `geometry` (config_props at plan time: expression parse/eval errors and refusals before output; legacy yuvj links refused through the linear planner's `negotiatedFormat`), `frame`. Eleven STRING options (c0..c3 and the y/u/v, r/g/b/a aliases); per-colour av_expr tables over val 0..65535 with gammaval/gammaval709 funcs1, cached per step and link. |
| median | frame (`refusesCommands`, `timeline`) | `formats`, `geometry` (refuses formats without frame storage and columns past the uint16 cursor range), `frame`, `parseTimed` + `actorFrame` (`enable=`; a disabled frame passes through). INT `radius`/`planes`/`radiusV` plus FLOAT `percentile`; check_params clipping, float32 threshold, and `filter_plane_8`'s uint16 coarse/fine column histograms walked as one slice job ([median.md](median.md)). |
| hue | frame (`refusesCommands`, `timeline`) | `formats`, `geometry` (refuses formats without frame storage), `frame`, `parseTimed` + `actorFrame` (`enable=`; a disabled frame passes through). STRING `h`/`s`/`H`/`b` expressions, constant only (per-frame variables and stateful functions refused); float32 fields with Native's clipping, lrint `compute_sin_and_cos`, and the eight-bit `create_chrominance_lut`/`create_luma_lut` tables ([hue.md](hue.md)). |
| drawbox / drawgrid | frame (`refusesCommands`, `timeline`) | `formats`, `validate`, `geometry` (config_input at plan time: the six-round x/y/w/h/t evaluation with Native's EINVAL message, platform-dependent int conversions refused; sar/dar on non-square scoped links refused), `timedGeometry` (configures the link with its sample aspect ratio), `frame`, `parseTimed` + `actorFrame` (`enable=`; a disabled frame passes through). STRING expressions over `var_names`, av_parse_color or `invert`, BOOL `replace`; `draw_region` with the contracted double blend and `draw_region_rgb_packed` with the contracted float blend, 32-bit wrapping membership ([drawbox.md](drawbox.md)). |
| palettegen | rate (`chainOnly`, `refusesCommands`) | `formats` (bgra), `geometry`/`timedGeometry` (16x16, 1:1), `rateClock` (input clock), `rateConverter` (histogram per pushed frame read through `video(frame)`; single-mode palettes per frame, the stream palette at EOF). See [palette.md](palette.md). |
| paletteuse | join (`refusesCommands`) | `padFormats` (bgra, bgra -> pal8), `geometry` (main size, 256-pixel palette check), `framesync` (dual-input parameters), `primaryClock`, `joinInstance` (palette, tree, cache and diff state). Graph and stream paths only. See [palette.md](palette.md). |
| overlay | join (`refusesCommands`) | `formats` (main and output), `inputFormats` (the overlay pad's own list), `geometry` (main size; placement refusals), `combine` (null overlay passes main), `joinSync` (framesync dual-input settings after eof_action/shortest/repeatlast, output clock `first`). See [overlay.md](overlay.md). |
| blend | join (`refusesCommands`) | `formats` (vf_blend pix_fmts), `geometry` (equal sizes, Native's EINVAL; eight-bit storage refusal), `combine` (null bottom passes top), `joinSync` (framesync dual-input settings, clock `first` with `refuseSyncTimeBase`: inputs whose framesync time base is not top's are refused by `checkJoinClock`). All 40 modes at depth 8 with the fmadd contraction, the bleach vector-loop saturation and the host cosf table. See [blend.md](blend.md). |
| blackdetect, freezedetect, scdet | rate (`chainOnly`, `refusesCommands`, `reportsFrames`; blackdetect `uninitLog`) | `formats` (Native lists; blackdetect's depends on `alpha`), `validate` (eight-bit storage), `rateClock` (input clock), `rateConverter` (`video-detect.ts`: frames pass with `metadata` and `report` log lines; scdet `sc_pass` drops frames; freezedetect and scdet hold their reference frame). See [blackdetect-freezedetect-scdet.md](blackdetect-freezedetect-scdet.md). |
| tblend | rate (`chainOnly`, `refusesCommands`) | `formats`, `validate` (eight-bit storage), `rateClock` (input clock), `rateConverter` (`video-tblend.ts`: the first frame held as prev_frame, each later frame blended over it with its own pts and duration). See [blend.md](blend.md). |
| tmix | rate (`chainOnly`, `refusesCommands`) | `formats` (every non-paletted, non-bitstream, native-endian format), `validate` (eight-bit storage when frames > 1), `rateClock` (input clock), `rateConverter` (`video-tmix.ts`: a window of the last `frames` frames, the first replicated, one fresh frame per input with its pts and duration 0; uint16 running sums on the equal-weight fast path, fmadd-accumulated binary32 weights otherwise). See [tmix.md](tmix.md). |
| framerate | rate (`chainOnly`, `refusesCommands`) | `formats` (vf_framerate pix_fmts), `geometry` (eight-bit storage, even 4:2:0 heights), `rateClock` (config_output reduced time base, fps rate), `rateConverter` (`video-framerate.ts`: the activate loop over f0/f1 with clones, 1/128 blends with f0 properties and lazy scene scores). See [framerate.md](framerate.md). |
| separatefields, weave, doubleweave, telecine, fieldorder, setfield, setparams | rate (`chainOnly`, `refusesCommands`) | `formats` (weave: no PAL; telecine: no PAL or bitstream; fieldorder: no vertical subsampling), `geometry` (separatefields half height with the even-height EINVAL and the 4:2:0 4n+2 refusal; weave/doubleweave double height), `rateClock` (config_props_output / config_output clocks, not reduced), `rateConverter` (`video-interlace.ts`; outputs set the interlaced and top-field flags), `upstreamStep` (fieldorder writability, flag provenance), `colorProperties` (setparams). See [field-filters.md](field-filters.md). |
| fieldmatch, decimate, detelecine | rate (`chainOnly`, `refusesCommands`) | `formats` (fieldmatch: yuv444p/422p/420p/411p/410p; decimate: vf_decimate pix_fmts; detelecine: no PAL or bitstream), `validate` (fieldmatch: executable 8-bit YUV and the undefined-read shape refusals; decimate: more than eight bits refused, the chroma block EINVAL), `rateClock` (fieldmatch: input clock; decimate: 1/fps * cycle/(cycle-1); detelecine: time base * sum/2n), `rateConverter` (`video-ivtc.ts`), `upstreamStep` (fieldmatch order=auto flag provenance; detelecine: no rate operator upstream), `downstreamCheck` (detelecine: only pass-through nodes, a converting scale or the output downstream). See [ivtc-filters.md](ivtc-filters.md). |
| psnr, ssim | join (`refusesCommands`) | `formats`, `geometry`, `frameSyncLayout` (dual-input layout after `ff_framesync_configure`), `syncInstance` (config_input_ref geometry, do_psnr/do_ssim, uninit summary), `outputFiles` (stats_file). Frame metadata `lavfi.psnr.*`/`lavfi.ssim.*`, stats lines and summary logs match Native byte for byte. |
| curves | frame (`refusesCommands`) | `formats`, `frame`. INT `preset` (11 presets) and `interp` (natural/pchip) plus STRING point lists (master/m, red/r, green/g, blue/b, all) parsed with av_strtod; double natural-spline or PCHIP graphs with fmadd/fmsub-modelled contractions, master composed into R/G/B, packed + GBRP eight-bit LUT kernels. |
| rotate | frame (`instance`, `refusesCommands`) | `formats`, `validate`, `geometry` (config_props at plan time: angle parse with the rotw/roth func1 table, the out_w/out_h/out_w evaluation order with Native's EINVAL, the SET_SIZE_EXPR early return and config_links' zero-size fallback; frame-varying angles refused on the scoped paths), `timedGeometry` (stamps the link and expression profile), `frame` (stateless), `instance` (one angle AVExpr per stream, n = frame_count_out, t = TS2T). int_sin with the reference build's folded cosine, interpolate_bilinear8 or nearest sampling, simple_rotate quarter turns, ff_draw_color fill or `none` ([rotate.md](rotate.md)). |
| chromakey, hsvkey, lumakey, despill | frame (`refusesCommands`, `timeline`) | `formats`, `frame`, `parseTimed` and `actorFrame` for `enable=`. chromakey: COLOR/FLOAT/BOOL options, the binary64 3x3 chroma window whose edge slots keep their state per slice (slice count from the thread profile); hsvkey: float32 with fmadd contractions and the host `atan2f`/`cosf`; lumakey: binary64 keys with integer ramps; despill: float32 with fmadd contractions ([keying.md](keying.md)). |
| alphaextract | frame (`refusesCommands`) | `formats` (the vf_extractplanes input list), `outputFormats` (`gray`), `validate` (EINVAL for formats without alpha), `geometry`, `frame` ([keying.md](keying.md)). |
| alphamerge | join (`refusesCommands`) | `formats` (main pad), `inputFormats` (`gray` key pad), `geometry` (equal sizes), `combine`, `joinSync` (framesync dualinput with the main input's clock; other time base pairs refused) ([keying.md](keying.md)). |
| lut3d, lut1d | frame (`refusesCommands`) | `formats` (vf_lut3d.c pix_fmts), `validate` (the seven eight-bit layouts), `inputFiles` (`file=`), `frame`. The LUT file (.cube/.dat/.3dl/.m3d/.csp; lut1d .cube/.1dlut/.csp) is parsed at parse time from the command's loaded files; eight-bit interpolation kernels with the reference build's fmadd contractions ([lut3d.md](lut3d.md)). |
| haldclut | join (`refusesCommands`) | `formats`, `geometry` (config_clut level checks), `frameSyncLayout` (dual input), `syncInstance` (CLUT reload per clut=first/all, lut3d's kernel) ([lut3d.md](lut3d.md)). |
| noise | frame (`instance`, `refusesCommands`) | `parse`/`parseTimed` (AV_OPT_TYPE_INT/FLAGS through opt.c rules, init's all_* merge; the scoped parser marks temporal/averaged configurations), `formats` (planar formats with a byte-multiple first component, AVPixelFormat order), `geometry` (scoped refusal of frame-to-frame state before output), `frame` (one NoiseState per step for frame-invariant configurations) and `instance` (per-stream generator, temporal shifts and averaged shift pointers). av_lfg noise tables with the reference build's fmadd and float clip ([noise.md](noise.md)). |
| vignette | frame (`instance`, `refusesCommands`) | `parse`/`parseTimed` (expressions parsed at init with Native's EINVAL; r, time/print and unported libm calls refused; the scoped parser marks dither and per-frame state), `formats`, `geometry` (scoped refusal before output), `timedGeometry` (link shape, sample aspect ratio and profile), `frame` (frame-invariant configurations) and `instance` (dither LCG, n/t/pts evaluation, the NaN switch to per-frame evaluation). Float factor map with the fused chroma store ([vignette.md](vignette.md)). |
| deband | frame (`refusesCommands`) | `formats(step)` (pix_fmts, or cpix_fmts with coupling), `frame` (stateless; offset tables memoized per step and link size). libsystem_m sinf/__sincosf_stret offset tables and the eight-bit deband_8_c/deband_8_coupling_c kernels ([deband.md](deband.md)). |
| vibrance | frame (`refusesCommands`) | `formats`, `frame`. Seven FLOAT options (intensity, r/g/b balance, r/g/b luma) plus BOOL `alternate`; float32 saturation-weighted luma lerp with fmadd-modeled luma sum and intensity factors, packed + GBRP eight-bit kernels. |
| colorcorrect | frame (`refusesCommands`) | `formats`, `frame`. Five FLOAT options (rl/bl/rh/bh/saturation) plus INT `analyze` (manual/average/minmax/median); per-frame chroma analysis over the captured filter-thread slice profile, float32 PROCESS on both chroma planes. |
| colorcontrast | frame (`refusesCommands`) | `formats`, `frame`. Seven FLOAT options (rc/gm/by contrasts, their weights, pl); float32 PROCESS with fmadd/fmsub-modeled opponent terms, FLT_EPSILON lightness rescale and the sum<=FLT_EPSILON pass-through. |
| cas | frame (`refusesCommands`) | `formats`, `frame`. FLOAT `strength` plus FLAGS `planes`; 3x3 clamped-edge contrast-adaptive sharpening with float32 amp/weight and fmadd-modeled output on gray, planar YUV/YUVA and GBRP. |
| edgedetect | frame (`refusesCommands`) | `formats(step)` by mode (wires gray; colormix gbrp, gray; canny planar YUV, gbrp, gray), `frame`. DOUBLE low/high truncated to uint8 at init, INT `mode` with constants, FLAGS `planes` (range not enforced); gaussian, sobel, non-maximum suppression and hysteresis on tight per-plane buffers. |
| pixelize | frame | `formats`, `frame` |
| shuffleplanes | frame | `formats(step)` computed from the maps (throw if none qualifies), `frame` |
| chromashift | frame | `formats`, `validate` (refuses yuva420p), `frame` (repeats the check) |
| erosion, dilation, deflate, inflate | frame | `formats`, `geometry` (refuses width-1 planes of the negotiated format, keeps the size), `frame` (repeats the check) |
| il | frame | `geometry` (refuses odd processed plane heights), `frame` |
| field | frame | `geometry` (height `(h + top) / 2`; refuses `bottom` when `h == 1`, and when `h % 4 == 2` with vertically subsampled chroma in the negotiated format), `frame`. The default timed aspect is kept. See [Limits](#limits) for H.264 framecrc. |
| fillborders | frame | `formats`, `geometry` (border and `margins` width refusals), `frame` |
| epx | frame | `formats` (packed RGBA), `geometry` (`n` times the size), `frame` bounded by `maxFrameBytes` |
| zoompan | rate (`chainOnly`, `refusesCommands`) | `formats`, `validate` (eight-bit planar layouts of the shared scaler), `geometry` (`s`, or the input size after `s=none`), `rateClock` (1/fps), `rateConverter` with `activate` and `push`: nb_frames SWS_BICUBIC crops per input frame. Also `stateful`. See [zoompan.md](zoompan.md). |

None of them needs `actorFrame`, `timedGeometry`, `timeline`, `geometryCommands`, `stripsFrameRate` or `stateful`. Their `enable=` options and runtime commands are refused.

## Merging parallel additions

`registry.ts` keeps one import line and one array line per operator, each array line ending with a comma. Branches that each add one operator therefore touch disjoint lines, or adjacent lines at the end of the import block and the array.

The coordinator resolves conflicts in this file by keeping both sides: every import on its own line, and every array entry on its own line with a trailing comma. The repository's `.gitattributes` marks `packages/avfilter/src/video-ops/registry.ts` (and the audio and container registries) `merge=union`, so a local `git merge`, `git merge --squash` or `git rebase` keeps both sides automatically. Hosted merge buttons may not honour it; merge locally. After the merges, `npm run typecheck` and `tests/unit/video-operator-registry.test.ts` confirm the union: a lost import is a type error, and a duplicate entry fails registry validation.

## Limits

- **Sample aspect ratio on H.264/MP4 framecrc.** `packages/avformat/src/mp4-h264.ts` derives the header's sample aspect ratio from `VideoFilterStage`. It special-cases `operation==='transpose'` and treats any other size change as a scale. A linear-path operator whose size change keeps the aspect ratio unscaled (field halves the height and keeps the aspect ratio) therefore reports a different aspect on H.264 input than native does. Uniform scaling such as epx is unaffected. Until that module reads the aspect ratio from the descriptor, size-changing operators should prove the H.264 framecrc header on that path, or not rely on it.
- **Geometry commands.** They reach `resize` nodes through dynamic scale and every other answering node through crop state. A new operator that answers `w`/`h` commands needs its own runtime service in `activation/actors.ts`.
- **Format-list checks.** The frame-graph and timed negotiators do not re-check `formats(step)` output, because `format=` lists keep their former diagnostics there. An empty or invalid list fails during negotiation with `Unsupported branch converter` instead of the linear path's `Invalid video format candidates`. The registry test checks the contract for every example.
