# PBM streamcopy time selection

Declared PBM image2pipe/pbm_pipe streamcopy supports input seek/duration,
output seek/duration and packet limits with copyts/start_at_zero. The source is
random-access virtual I/O; Native comparisons use regular files. Demuxer-specific
failed seeks, parser flush and paged semantic whole-file packets reuse the
existing PBM seek implementation, rather than approximating seek by frame drops.

Input EOF and output selection compare estimated packet DTS in microseconds.
Output timestamp offsets round in the packet clock. Limits count selected
packets; encoded packets are never decoded or filtered. Empty framecrc outputs
retain probed dimensions and the stream clock. Rate selection is described in
[pbm-copy-rate.md](pbm-copy-rate.md).

For these demuxers the effective input start timestamp is unknown. The pinned
copyts input-duration expression includes that signed64 sentinel unless
start_at_zero is enabled. Explicit signed64 arithmetic preserves the observed
positive/negative seek behavior. This is scoped pinned-reference behavior,
not a portable claim about C signed overflow or all FFmpeg input formats.

The final source-generation fence precedes transactional publication. Iterator
cleanup covers output-policy/open failures. Oversized post-flush packets use the
existing demux-error fallback: default status 0 or status 183 with xerror,
retaining Native's published header and explicit published-output reporting.

Scoped evidence covers 3,840 complete Native files/statuses each on Node and
actual local workerd/R2, six publication fault controls and four 2GB sparse seek
cases. Sparse cases read 4,097 bytes each in the virtual adapter. This is local
bounded-path evidence; general scheduler/diagnostic/error-policy parity and
production Cloudflare resource/conformance measurements remain incomplete.

The cumulative source also passes 315 existing regression tests in 16
differential/Workers files, with no failures or skips. The isolated harness
redirects both package and relative imports to the same candidate modules.
