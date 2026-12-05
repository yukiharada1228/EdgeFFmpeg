# QOI command execution

`FFmpeg` with `createMediaBackend()` and the real Node launcher now connect the
public QOI codec/parser APIs to finite input/output commands. The
portable backend does not invoke a Native process or require a codec Wasm module.

Accepted inputs are `-f image2pipe -c:v qoi`, `-f qoi_pipe`, and declared
`-f rawvideo` when encoding QOI. Undeclared inputs are recognized from the
14-byte QOI header using the pinned Native signature, unsigned nonzero
dimensions, channel and color-space conditions. Extensions do not select QOI.
The exact accepted source handle is retained; reads are bounded and cancellable.
One input/output, absolute distinct virtual
paths and a constant decoded width/height/pixel format are required. Image
input supports rawvideo decoding, QOI re-encoding and packet copy. Raw input
supports QOI encoding. Output muxers are `image2pipe`, `rawvideo` and `framecrc`,
with explicit codec selection, zero/finite/unlimited frame limits, supported
frame-rate expressions, stream maps, bitexact headers and overwrite policy.

QOI encoder format negotiation covers the tested bounded RGB, alpha, gray,
planar/semiplanar YUV, packed RGB16/systematic, monochrome and palette inputs.
Native QOI selects RGB24 for the tested palette input even when palette alpha
is present; an explicit RGBA output requests alpha storage. Color conversion
uses the configured reference arithmetic or explicit scalar dispatch. Decoded
QOI converts into fourteen tested bounded 8-bit output layouts. Raw input
`-color_trc linear` carries the transfer tag. On re-encoding, the first frame delivered to the encoder establishes its
transfer context. The decoder retains the probed first header as its transfer
default for later unspecified headers. Without output time selection the first
input frame establishes the encoder context, matching Native even when later
QOI packet color-space bytes differ. Mixed transfer patterns have explicit
complete-file comparisons; per-frame encoder-context changes are not invented.

The backend reserves a conservative frame/packet working set, rejects unknown
options before opening files, bounds converted-frame/state storage and writes
chunks through the existing output group. It does not fetch another media
packet beyond the frame limit. A final one-byte accepted-generation check runs
before publication, including zero-frame headers. R2 controls cover changed
bytes, equal-byte replacement, final read errors/short reads/cancellation,
write failures and cancellation. Failure aborts staging. This final read and
output commit are separate operations and are not atomic source/output locking.

Scoped local darwin-arm64 evidence passes 312 tests: 75 Node differential
groups, 234 actual workerd/R2 groups and three preflight/read unit tests.
Node and workerd each compare 2,832 complete Native command outputs: 1,512
basic cases, 672 format/conversion cases and 648 mixed-transfer cases. The R2
suite also includes 56 publication fault controls. Eight additional real Node
launcher comparisons pass. Full unit verification passes 3,120 cases with 11
platform exclusions; complete type/declaration/lint/boundary checks and capability
regeneration also pass. Raw evidence is under `.build/qoi-cli`.
The first attempts retain the missing frontend color_trc registration and a
fault-test row selection error; no comparison cases were removed to pass.

Filename/image patterns, broader timestamp/error policies and scheduling/filter graphs, multiple streams, changing decoded geometry/formats,
broader encoder options, malformed-input/error-policy parity and production
Cloudflare certification remain unfinished. Strict decoded raster validation
can differ from Native's unspecified malformed/truncated pixel behavior. Full
FFmpeg compatibility is not established.

Automatic probing adds 648 complete Native output comparisons in Node and
648 through workerd/R2, covering both channel layouts, both transfer flags,
three input rates, three codecs, three muxers, frame limits and bitexact mode.
Probe controls also cover invalid headers/providers, stalled-read cancellation
and retained source capabilities. Recognition does not relax decoder budgets
or strict malformed-raster validation.

Finite `-vf` linear graphs now reuse the public video filter planner, including
format negotiation, reflection, transposition and bounded constant-size scaling.
The QOI encoder selects RGB24/RGBA from the negotiated filtered format. Plans
reserve frame, state and intermediate storage before opening output and dispose
filter state on completion or failure. Streamcopy rejects filtering before I/O.
The scoped matrix covers twelve chains, decoded/raw input, both source layouts
and transfer flags, rawvideo/QOI codecs, three muxers and zero/two frame limits.
General scheduling and graph topologies beyond the shared linear planner remain
unimplemented.

Scoped filter validation passes all 310 QOI CLI workerd/R2 tests, including
28 additional filtered publication fault controls. The twelve filter groups
compare 864 Native outputs in Node and another 864 through R2. Eight added real
Node launcher cases pass. Full units pass 3,133 cases with 11 platform exclusions;
this is local development evidence and does not establish Linux or production
conformance. Raw reports are `.build/qoi-filter-*.json`.

Output `-s` (including matching video stream aliases) now adds the shared
planner's final scaling stage, after the requested filter chain. Pixel format
negotiation includes that stage. Last matching size wins, unmatched audio size
options are ignored, and packet copy ignores output sizes as Native does.
Invalid selected decoded-output dimensions fail before virtual input/output I/O.
The size matrix covers 528 complete Native outputs per Node/workerd runtime,
including combined filters, explicit pixel formats and packet copy.

Input `-r` and matching video stream aliases now set the decoder clock. The last
matching value wins independently of demux timing. As in pinned Native
`ffmpeg_demux.c`, an explicitly selected input format also receives the final
typed `-r` value in its format-level framerate dictionary, including an audio
stream specifier that does not match the video decoder. Automatically probed
input retains its original demux rate and only applies matching decoder values.
Packet copy rescales its original packet timestamps/durations into the selected
output clock; decoded output uses the forced decoder clock. Invalid selected
rates produce Native's exit code 234 before output publication. Output clock, fps scheduling and output time selection are connected below;
finite regular-file input seeking is described below.

The scoped input-rate matrix compares 756 complete successful Native outputs
per Node/workerd runtime, plus eleven invalid input refusals per runtime. It
covers rawvideo, image2pipe, qoi_pipe and undeclared inputs, transfer/channel
flags, codecs, three muxers, expressions, fractional rates and stream selectors.
Thirty-six successful rows explicitly retain Native's ignored invalid audio
rate on automatically probed video input. Failed exploratory runs are retained
under `.build/qoi-rate-*`; the final reports distinguish complete and filtered
suite results.

Output `-r`, `-fpsmax`, `-fps_mode` (CFR/VFR/passthrough) and
`-enc_time_base` now use the shared output-clock and encoder-sync components.
Compressed output runs retain immutable payloads, duplicate/drop frames under
mux backpressure and flush the shared EOF history. The output frame limit is
applied to emitted frames; reaching it avoids reading another input packet.
Copy preserves packet payloads and rescales into output `-r`; encoder clock and
sync mode options are ignored for copy, following Native. Zero-frame QOI output
uses the selected output clock in its framecrc header.

The clock matrix covers all four input routes, both source channel layouts,
raw/QOI/copy codecs, three muxers, zero/two/unlimited frame limits, forced input
rates, fractional clocks, explicit demux/filter clocks and filter/size
composition. Node and workerd each compare 2,412 successful complete Native
outputs and sixteen invalid output-clock refusals. Additional R2 publication
faults and a duplicate-output read-limit unit control exercise cleanup and
backpressure. Native comparisons remain scoped development evidence; broad
timestamp/error policies, broader scheduling, changing input geometry and
production conformance remain unfinished.

Output `-ss`, `-t` and `-to`, together with input `-t`/`-to`, now compose with
QOI copy, decoding, encoding, filters and fps scheduling. Decoded trim boundaries
round in the decoder clock, while packet copy retains whole packets and compares
microsecond DTS boundaries. The encoder deadline also applies when a short output
duration rounds to zero filter ticks. Invalid durations and stop/start relations
match Native exit 234 before publication. Input `-ss` is described below.

The time matrix compares 4,158 successful complete Native outputs per Node/workerd
runtime: ordinary boundary/zero/negative-start selections, mixed transfer headers,
forced input rates and filtered/final-size combinations. Twenty-four invalid time
requests per runtime compare Native refusals. Additional real launcher cases,
zero-duration read bounds and R2 publication faults supplement these comparisons.
This remains finite scoped compatibility, with broader timestamp/error policies, malformed
recovery, changing geometry and production conformance unfinished.

Input `-ss` now compares seekable virtual handles against regular Native files.
Indexed qoi_pipe/automatic input reproduces the generic-index parser flush and
replay behavior; an unknown parsed position can warn and leave empty input with
exit zero. Non-indexed image2pipe continues after the Native seek scan. Rawvideo
uses the shared physical input range and stream-info probe accounting. The exact
accepted handle and its size/read/probe capabilities are captured before replay;
seeking does not reopen the source. Empty post-seek output retains Native's source
clock fallback. The signed32 post-flush whole-file extent failure is bounded
without allocating the logical source size.

The seek matrix compares 3,178 complete regular-file Native outputs per Node and
workerd runtime, including streams larger than the normal AVIO buffer, forced
raw cadences, output time/fps composition and mixed transfer defaults. Twelve
invalid requests per runtime match Native exit 234. Nine additional real Node
launcher cases, 42 R2 publication faults and source-retention/cancellation/extent
controls supplement the comparisons. The latest QOI CLI checks pass 270 Node
comparison/launcher tests, 603 Workers tests and nineteen unit controls. Full
units pass 3,142 tests with eleven platform exclusions. Broad malformed recovery,
broader timestamp policies, image patterns, arbitrary parameter changes and production
conformance remain unfinished. Reports are under `.build/qoi-seek/`.

Global `-copyts`/`-nocopyts` and `-start_at_zero`/`-nostart_at_zero` now use the
shared last-option-wins timestamp settings. Seeking preserves the original
source-clock positions under copyts; raw physical ranges and decoded trim starts
use the same setting. Packet-copy input limits retain Native's signed64 start
calculation, including its distinct start_at_zero behavior. Output clock and time
selection compose with these flags.

The flag matrix compares 3,645 successful complete Native outputs per Node and
workerd runtime across five flag orders, four seek settings, input/output time
limits, codecs, muxers, frame limits and longer input. Six additional real Node
launcher cases and 42 R2 publication fault controls supplement the comparisons.
These scoped checks do not establish arbitrary timestamp/error-policy or
production conformance.

Declared QOI decoding now accepts deterministic Native packet framing, including
ignored signatures and nonstandard end markers, while the owned codec API
remains strict by default. See [decoder errors and framing](qoi-decoder-errors.md).
Undefined Native raster tails remain an explicit refusal.
