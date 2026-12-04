# PNG input seeking and timestamp preservation

PNG command execution now accepts input `-ss`, `-copyts`, `-nocopyts`,
`-start_at_zero` and `-nostart_at_zero`, with last-option precedence. It preserves
probe geometry for an empty post-seek stream, independently owns the active
iterator, and retains the accepted source handle. Decoder/input offsets and
streamcopy DTS/PTS remain separate. Rawvideo-to-PNG input seeking uses the shared
raw stream-info/range calculation. Input durations, output time/rate selection,
filter registration/history, encoder clocks and final sizes remain composed.

The finite PNG generic-seek model follows the pinned parser/index flush path.
For png_pipe/automatic input, the first parser position can be replayed; later
positions are unknown. A failed indexed seek can leave EOF. Nonindexed
image2pipe retains the parser's post-scan position after failed seeking. These
failures warn and continue with Native state rather than becoming fatal command
errors or an invented frame skip. Reads remain paged, packet/frame counts bounded
and cancellation checked; oversized Native whole-file demux packets are refused
without allocating the file. Input/source generation fences still precede output
publication, including empty output. Scaler state is processed before time trim.

Dedicated verified Darwin and locked-container Linux Native references provides actual file transport and
png_pipe, so these tests compare regular file input and direct automatic/indexed
routes rather than using the old pipe-only image2pipe equivalent. The comparison
matrix contains 594 groups and 15,138 complete commands per Node/R2 runtime:
33 seek/timestamp/clock/filter profiles, all fifteen wire formats under explicit
image2pipe, direct png_pipe/automatic RGBA8 routes, codecs/muxers, zero/two/all
frame limits, and rawvideo-to-PNG. The real trusted-module Node launcher adds
198 commands. Twenty-four R2 cancellation/write/source-generation failures publish
no output or temporary objects. Five units check owned replay, failed-seek parser
position, unknown-index EOF, oversized packet preflight and bounded cancellation.

Linux candidate run 47422258570 passed 1,254 assertions from source 8cbf216.
Its exact source tree, all outputs, independent-path binaries/static zlib and
original pin restoration were audited before adopting the Linux reference. The
three Native comparison files now join normal bootstrap/CI verification, which
checks the seek reference before and after comparisons. Generic unit and R2
failure controls need no Native reference. This evidence does not cover later
low-color/dynamic-format changes, arbitrary metadata/filters, complete malformed
input parity or production memory/CPU certification. See [seek reference](png-seek-reference.md).
