# PBM decoded input seeking

The ordinary decoded `image2pipe`/`pbm_pipe` path accepts input `-ss`,
`-copyts`/`-nocopyts` and `-start_at_zero`/`-nostart_at_zero`. Input duration,
output time selection, synchronization, encoder clocks and frame limits compose
with seeking. Streamcopy input seeking remains explicitly unsupported. Decoded input rate
overrides are documented in [pbm-input-rate.md](pbm-input-rate.md). This is scoped compatibility, not complete image2 CLI
or scheduler conformance.

The input handle supports random access, so the reference transport is a regular
file. Native standard-input seeking behaves differently. The fixed Native
demuxers also differ: image2pipe reports failed seeking after consuming packets;
pbm_pipe uses a generic index. Following parser flush, its first semantic packet
spans the file, only the first parsed frame has a known file position, and a
positive seek may fail after flushing the remaining queue. The implementation
preserves these effects rather than replacing demux seeking with frame dropping.
A failed seek emits an `input-seek-warning` and continues with the resulting
parser state. Exact Native diagnostic text is not reproduced.

`pbm-whole-packet.ts` represents that semantic packet with a 4 KiB page cache,
bounded physical reads and bounded individual output packets. Normal parser mode
retains its 4096-byte semantic input blocks. Packet positions follow the parser's
four-entry timestamp descriptor ring. Sources above the signed32 demux-packet
extent produce the scoped Native demux-error/header fallback: default status 0,
or status 183 under `-xerror`, without reading the entire sparse source.

Input seek ticks round in the source clock. Accurate input trimming precedes user
filters; input duration starts at the first accepted valid frame. Output-seek
preroll still updates filter histories. Copy timestamps retain source timestamps;
the shared start-at-zero policy is applied separately. Existing generation
fences, cancellation, bounded writes and transactional output cleanup remain
active.

Native asynchronous output stopping has nondeterministic decoder diagnostic
counts at queue boundaries. The checked-in known-difference record documents
144 repeated runs with identical output bytes/status and either zero or one
diagnostic. Only the new single-corrupt-packet tail fixture accepts that causal
range inside the default queues/active stages. Required and distant packets,
other recovery fixtures, output bytes and exit codes retain strict comparisons,
with the single exact GAPS exception below.
Multiple corrupt packets at those boundaries, threshold-sensitive error-rate
policies and general scheduler behavior remain unverified.

Differential and actual workerd/R2 tests compare regular-file Native outputs for
signed seeks, both demuxers, timestamp modes, damaged/gapped/truncated inputs,
multiple source pages, low-color conversion, scalar/host arithmetic, output
formats, fractional and extreme clocks, and publication failures. The test-only
`tools/differential-runner/pbm-whole-packet/build.mjs` builds a direct SDK oracle
with pinned static-library and compiler provenance; no Native executable is
imported into the media runtime. Stop characterization is reproducible with
`tools/differential-runner/pbm-whole-packet/characterize-stop.mjs`.

One exact GAPS/pbm_pipe/seek-zero/PBM-raw-output/rate 50/duration 0.12 command
also has Native diagnostic counts 4 or 6 with identical bytes/status. A fresh
120-run, four-process Native characterization reproduced both. Its exception
is bound to the full input SHA256 and exact option arrays; both Native and Edge
must belong to the discrete set {4,6}, not the interval 4..6. A separate audit
checks 120 current-host Native draws, payload/status stability and rejects changed
input/options or count 5. The other 719 cases of each 720-row seek GAPS matrix retain exact
counter comparison. The initial 341-pass/1-failure report is retained. This is
not full scheduler or diagnostic certification.
