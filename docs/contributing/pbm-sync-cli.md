# Synchronized PBM encoding from rawvideo

The ordinary `FFmpeg.exec` / `createMediaBackend` path now shares the streaming
rawvideo timing adapter when encoding declared rawvideo input into PBM. Rawvideo,
image2pipe and framecrc outputs contain the encoded P4 packets. Framecrc retains
`pbm` as its codec identifier; the generic timed mux defaults to `rawvideo` for
its other callers.

Output rate, maximum rate, synchronization mode and encoder clock use the same
resolvers and timing kernel as rawvideo encoding. Input/output seeking, durations,
copyts and output frame limits preserve source-cadence filtering before output
synchronization. The selected PBM format remains monow. Explicitly selected
rawvideo decoders and forced input clocks pass through the shared input resolver.
Inferred cadence now selects that path even without explicit synchronization
options, keeping decoded source timestamps distinct from the encoder clock.

P4 encoding is stateless with respect to output timestamps: an owned encoded
payload is retained while copies are drained under backpressure. The mux handles
PBM codec identification and encoded packet lengths, including P4 header bytes.
Frame/packet budgets cover the encoder and retained header payloads; publication
checks the accepted input generation after the last output copy. Cancellation or
write/fence failure aborts the staged output. The filter plan and synchronizer
are released on completion, early limits and failure.

The existing PBM decoder and streamcopy paths are separate. Raw-input requests
using legacy decoder-error policy flags keep their existing path unless they
request timing selections; this change does not claim complete error-policy
coverage for every option combination. It also does not add temporal filters,
compressed video state or general durable orchestration.

See [video-sync-cli.md](video-sync-cli.md) for the streaming timing model and
[video-sync-pipeline.md](video-sync-pipeline.md) for the separately checkpointed
component. Scoped results and reference provenance are recorded under
`.build/pbm-sync-cli`.

The scoped run passes forty new assertions: 2,666 complete Native files on Node,
630 on actual workerd/R2 and six R2 publication fault controls. The combined run
also passes 101 prior regressions, including ordinary rawvideo synchronization,
PBM encode/decode/copy and low-color conversion. No prior contract objects were
changed. Full npm run check passes, including 3,097 unit tests in 291 files
(eleven platform cases not applicable). These results do not certify all PBM
source timing/error-policy combinations or production runtime conformance.
