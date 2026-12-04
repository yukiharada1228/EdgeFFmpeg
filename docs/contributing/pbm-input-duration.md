# PBM-source input duration selection

The ordinary PBM image2pipe/pbm_pipe decoding path now accepts input `-t` and
`-to`. They compose with output seeking/duration, output rate/mode/clock options,
frame limits and rawvideo/PBM encoding. Input and output selections are parsed
separately, and `-t` takes precedence over `-to` in each scope. Invalid input
ranges are rejected before I/O. Streamcopy time selection is described in [pbm-copy-time.md](pbm-copy-time.md).

Input duration is applied before the user filter graph. As in the fixed Native
trim filter, its duration rounds to source ticks and starts at the first valid
decoded frame. A zero or sub-tick duration disables that input filter's duration
condition; this differs from the output encoder's exact deadline. Frames past
the input boundary do not advance user scaler/dither histories, while output-seek
preroll still does. Negotiation marks the inserted input trim, including when
its rounded duration is zero.

The existing recovering decoder and bounded cached-read/error accounting remain
in place. Once the input boundary is reached, new source reads stop at the
already buffered boundary; errors in cached packets retain the established
handling. Encoding initialization and output header fallback only consider frames
that passed input trim. Output copies still drain under backpressure, and final
source generation checks and transactional abort/cleanup remain active.

PBM decoded input seeking and timestamp policies are now implemented for the
scoped random-access file path. See [pbm-input-seek.md](pbm-input-seek.md) for
demuxer-specific behavior, bounded parsing and remaining limitations. Streamcopy time/seek behavior is documented in [pbm-copy-time.md](pbm-copy-time.md). Decoded input rate overrides are
documented in [pbm-input-rate.md](pbm-input-rate.md).

See [pbm-output-time.md](pbm-output-time.md) for output selection and
[pbm-input-sync.md](pbm-input-sync.md) for output synchronization and recovery.

Scoped verification adds 31 contracts. Complete Native file/status comparisons
cover 4,200 cases per Node and actual workerd/R2 runtime: both demuxers, three
output targets, ten input duration selections, three output selections,
scalar/host arithmetic, three muxers, four extra clocks and damaged/gapped/
truncated/all-invalid streams. Six R2 publication fault controls use a one-frame
input duration; invalid-time controls refuse I/O. The combined run passes 251
assertions, including 220 previous output-time/synchronization/recovery/error-rate
controls. Full npm run check passes 3,100 unit tests in 294 files, with eleven
platform cases not applicable, plus types/declarations/lint/package boundaries.
