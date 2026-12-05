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

The decoded FLAC command path now connects these positions to a fresh trusted
libFLAC decoder. A virtual range source retains the original metadata prefix and
reads frame bytes from the selected physical offset. The original accepted read
handle stays bound throughout both counting and encoding passes. A failed seek
supplies metadata followed by EOF; it does not restart at the first frame.

The frame bridge reconciles codec sample positions with the original parsed
start or selected seek DTS, including [retained terminal packets](flac-final-packet.md). Accurate selection then
cuts only frames actually reached, rebases them against the requested input
clock and retains a positive first-PTS gap. Input duration precedes user filters;
output selection follows the negotiated rate/filter stages. Explicit output
`-ss 0` differs from omitting output `-ss` when an input seek leaves such a gap:
Native's duration trim and encoder recording-time gate depend on that distinction.
The scope records `seekSpecified`, and a recording-time gate evaluates real
frame PTS rather than inventing a scalar sample cutoff.

Public backend tests compare complete files, statuses and actual publication on
Node, R2/workerd and the real launcher. They cover 8 kHz stereo 16-bit 17/257/4097-sample inputs,
zero/large metadata padding, known/unknown totals, signed and fractional seeks,
output time/seek, finite padding/reframing/volume/format filters, scalar rate
conversion, mono remix, frame limits and input duration/stop scopes. Separate
24-bit input cases exercise the wide decoder bridge. The scoped run passes
2,376 assertions: 2,352 complete Native output comparisons across Node/R2/launcher,
twelve invalid-stop refusal controls, four R2 failure/publication controls and
eight owned timing/lease/cancellation controls. Invalid stop ranges compare
refusal without output; Native status 234 is not equated with a generic backend
failure. The helper-only ordinal resolver still rejects an unprepared input
seek: the actual demux/decoder context is required.

Both ordinary and transformed decoded output revalidate the original accepted
source after mux preparation and before publication, including metadata-only
output following a failed seek. R2 cancellation, write failure, output-budget and
late source-generation mutation controls retain the prior published output and
leave no staging/multipart residue. Borrowed provider/runtime overhead remains
outside the owned-buffer accounting model.

[Compressed FLAC streamcopy seeking](flac-copy-seek.md) has subsequent scoped
evidence. General timestamp preservation beyond the [decoded flag scope](flac-decode-timestamps.md), pipe/nonseekable input,
fast-seek tables/cached-index policy, arbitrary malformed/recovering streams,
full metadata preservation and general filter/rate scheduling remain unfinished.
This finite current-host scope is not cross-platform or production certification.
