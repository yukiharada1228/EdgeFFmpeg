# PBM input output synchronization

The ordinary PBM image2pipe / pbm_pipe decoding backend now accepts output `-r`,
`-fpsmax`, `-fps_mode` and `-enc_time_base`. Both rawvideo and PBM encoders, and
rawvideo/framecrc/image2pipe muxing, use shared output option and clock resolution.
This extends the existing recovering decoder rather than replacing its parser,
metadata probe, error counters or bounded read-ahead policy.

Decoded frames retain source timestamps through filtering and conversion. The
encoder synchronizer retains owned encoded payloads and drains duplicate runs
one copy at a time. Output frame limits count emitted copies, while buffered
source packets retain the previous decode-error accounting behavior. Framecrc
uses the selected encoder timebase and normalized packet duration. If no valid
frame initializes the encoder, its header retains the Native input-clock
fallback even when an encoder clock was requested.

Filter reconfiguration constructs a replacement before disposing the previous
plan. Active filter, resize and synchronization contexts are released on all
exit paths. Synchronization initialization occurs before opening output, and
mux/write/fence failures abort the staged output. The existing final accepted
source generation fence still runs before commit, including after all input
reads are buffered.

Output synchronization on PBM streamcopy remains explicitly unsupported. Input
and output time trimming, decoder-rate overrides and timestamp flags for PBM
source streams remain separate work; rawvideo-to-PBM time selection has its own
supported path. See [pbm-sync-cli.md](pbm-sync-cli.md). This feature does not
certify general compressed/temporal graph state or production resource usage.

Scoped verification adds thirty-seven contracts: a before-I/O option control,
1,776 complete Native file/status comparisons per Node and workerd/R2 runtime,
and six R2 publication fault controls. Six output targets, twelve policies,
scalar/host arithmetic, three muxers and four extra source clocks are covered.
Corrupted, gapped, all-invalid and truncated streams retain Native output bytes,
exit codes and tested decoder-error counts under xerror and frame limits. The
combined run passes 189 assertions including 152 prior recovery/error-rate
regressions. Full npm run check passes 3,098 unit tests in 292 files, alongside
type/declaration/lint/boundary checks; eleven platform cases remain not applicable.

PBM-source output ss/t/to selection has since been connected to this path. See
[pbm-output-time.md](pbm-output-time.md) for filter preroll, duration clipping,
lazy header fallback and its separate evidence. Input-side timing and streamcopy
selection remain separate work.
