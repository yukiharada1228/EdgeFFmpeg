# PBM streamcopy time selection

PBM packet copy accepts input/output `-ss`, `-t` and `-to`, composed with
`-copyts`, `-start_at_zero` and output frame limits. It retains the original
packet bytes, duration and stream-info header metadata. Input/output `-t` takes
precedence over `-to` in its own scope; invalid ranges are rejected before I/O.
Forced decoder rates and output synchronization options for streamcopy remain
explicitly unsupported.

The source handle is a random-access file, so Native comparisons use regular
files. Input seeking reuses the demuxer-specific generic index/parser-flush
behavior in [pbm-input-seek.md](pbm-input-seek.md). A failed seek emits the scoped
warning and continues with the remaining parser state. The post-flush semantic
whole-file packet uses bounded physical pages and individual packet budgets.
Oversized sparse sources reproduce the demux error/header fallback and default
or `-xerror` exit policy without reading the entire source.

Streamcopy selection differs from decoded-frame trimming. Its duration checks
compare microsecond DTS estimates, and output seeking subtracts the rounded
packet-clock offset. A zero input duration stops copying immediately; it is not
the decoded trim filter's disabled-duration condition. An explicit output
`-ss 0` can discard negative timestamps that an absent output seek retains.
Only packets actually copied advance the output frame limit.

Under these default PBM demux settings, the pinned Native context has an unset
start time. Its input duration stop adds that unset start when `-copyts` is
enabled without `-start_at_zero`, and consequently copies no packets. This is
reproduced as a scoped Native behavior, rather than treating the unknown context
start as zero. The ordinary decoder and streamcopy paths therefore deliberately
have different time-selection rules.

Stream-info analysis still runs before packet selection with its existing
bounded replay/read-ahead limits. Header dimensions retain the Native probe
result even when time selection removes all output packets. Source generation
checks, cancellation, bounded writes and transactional abort/cleanup remain
active. A published demux-error header under `-xerror` is reported as a sealed
partial output with status 183.

Scoped Node and actual workerd/R2 matrices compare 21,600 complete Native
file/status outputs per runtime: both demuxers, five clocks, twelve combined
input/output selections, three timestamp policies, three output formats, four
frame limits and five valid/recovering/truncated source families. Additional
controls cover four sparse >2 GiB Native cases, eight pre-I/O invalid ranges
and six R2 publication failures. Exact log rendering, arbitrary input timestamp
origins, general image2 scheduling, measured production resource bounds and full
format conformance remain incomplete.
