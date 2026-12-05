# FLAC seek lookup primitives

The container API now exposes `readFlacSeekTimestamp` and `seekFlacTimestamp`.
They reproduce the pinned FFmpeg demuxer's default timestamp lookup and backward
binary search on a bounded random-access source. They return the selected byte
position and codec timestamp, or `null` when Native cannot establish a position.
They do not decode audio or move a mutable file cursor.

Pass the original metadata reader's `framesOffset` as `dataOffset` for a FLAC
file. Raw-frame input starts at zero. This distinction matters: Native first
looks up the minimum timestamp at that data offset, then searches backward from
physical EOF for its maximum. Interpolation, bisection and eventual linear
fallback retain the same position limits and nearest integer rounding.

The seek callback calls its parser once for each 1,024-byte raw packet and drops
unconsumed tails. This differs from ordinary demuxing, which resubmits those
bytes. An explicit `allowInputGaps` mode separates physical read coordinates from
logical parser/FIFO coordinates while retaining header scoring and CRC state.
The default parser/discovery behavior still rejects noncontiguous input.

A failed search can leave Native at EOF. For example, the short padded FLAC used
by the time corpus has a minimum timestamp but cannot establish a last timestamp.
The API returns `null`; a command adapter must preserve that failure behavior,
not restart decoding at zero or substitute ordinal trimming.

Callers provide `maxScanBytes` per timestamp lookup, `maxTotalReadBytes` across
the search, and Core resources/cancellation. Optional lookup/parser-call bounds
limit repeated searches. Borrowed provider spans and JavaScript/runtime overhead
are outside descriptor-buffer accounting. The functions snapshot source size,
read callback and search options; close parser/discovery reservations on every
exit; and observe late provider rejection after cancellation.

The independent development oracle calls the pinned demuxer callback and
`ff_seek_frame_binary`, linked against the verified reference libraries. Thirteen
raw, minimal-header and padded inputs exercise metadata offsets, unresolved last
frames, negative/zero/between-frame/past-end targets and both successful and
failed searches. Node compares 403 lookup/search results and actual R2/workerd
compares 152. R2 cancellation/read-budget controls and owned budget/provider/
late-read controls supplement those position comparisons. These are semantic
seek observations, not decoded audio or output-file parity.

Command integration remains unfinished: the FLAC CLI still refuses nonzero
input `-ss`. Connecting the selected byte position to a fresh decoder, accurate
sample trimming, input PTS rebasing, filters/time selection, transport failure
and publication remains necessary. Fast-seek tables/cached-index policy,
arbitrary malformed streams and full production/cross-platform conformance
are not established by this finite API scope.
