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

A dedicated verified Darwin Native reference provides actual file transport and
png_pipe, so these tests compare regular file input and direct automatic/indexed
routes rather than using the old pipe-only image2pipe equivalent. The comparison
matrix contains 594 groups and 15,138 complete commands per Node/R2 runtime:
33 seek/timestamp/clock/filter profiles, all fifteen wire formats under explicit
image2pipe, direct png_pipe/automatic RGBA8 routes, codecs/muxers, zero/two/all
frame limits, and rawvideo-to-PNG. The real trusted-module Node launcher adds
198 commands. Twenty-four R2 cancellation/write/source-generation failures publish
no output or temporary objects. Five units check owned replay, failed-seek parser
position, unknown-index EOF, oversized packet preflight and bounded cancellation.

The new Native seek oracle currently has a reviewed Darwin arm64 pin only.
Native comparison contracts are restricted to that platform and kept outside the
normal three-profile PNG comparison manifest until a Linux seek recipe/pin is
reviewed. Bootstrap verifies/builds the seek reference only on hosts with a reviewed
seek pin, without adding an unreviewed Linux requirement. Generic unit and R2 failure controls run without this Native reference.
No new Linux seek parity, arbitrary metadata/dynamic format behavior, arbitrary
filters, complete malformed-input parity or production memory/CPU certification
is claimed. See [seek reference](png-seek-reference.md).
