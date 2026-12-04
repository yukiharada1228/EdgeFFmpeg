# PBM input decoder frame rates

The decoded PBM path accepts input `-r` with the existing bounded video stream
selectors. As in the pinned CLI, the last typed rate also overrides the demuxer's
format-level `framerate` dictionary regardless of textual ordering against
`-framerate` or whether that last selector matches the video stream. Separately,
the last matching rate forces the decoder clock. An unmatched selector can
therefore change the demux clock without changing the forced decoder clock.

Forced decoding discards packet timestamps and generates a sequence beginning
at zero, advancing only for successfully decoded frames. Damaged packets retain
the existing decoder error policy without creating gaps in that sequence.
Demux seeking still uses the demux clock and its parser/index behavior. Accurate
input trim, copy timestamps, input/output duration, filter preroll and output
synchronization then use their respective existing clocks. If no frame decodes, an empty output keeps the demux-clock header fallback,
including when a different forced decoder clock was requested. Once a frame has
decoded, an empty output removed by input/output trimming keeps the decoder clock. Explicit encoder `demux` and `filter` clocks preserve this
distinction.

Rate parsing and option selection reuse the shared bounded video helpers.
Invalid rate controls refuse input/output opens. Streamcopy decoder-rate
overrides remain unsupported. General decoder scheduling, exact diagnostic
rendering and full image2/format compatibility remain incomplete; the existing
Native asynchronous-stop diagnostic known difference continues to apply.

The differential and actual workerd/R2 fixtures use seekable regular Native
input files. They compare complete output bytes and exit codes for valid,
damaged, initially invalid, all-invalid and truncated inputs; stream selectors
and precedence; both demuxers; timestamp policies; input/output time selection;
rawvideo/PBM encoding; and encoder clock choices. These new rate tests do not
certify asynchronous decoder diagnostic counts. R2 publication failure controls
and bounded reads/writes accompany the output comparisons. No Native process is
called by the media runtime.

Scoped comparison matrices cover 6,480 complete Native outputs per Node and
workerd/R2 runtime for nine rate/selector profiles, six time/encoder-clock
profiles, both demuxers, three timestamp policies, both codecs, xerror on/off
and five valid/recovering/truncated source families. Another 2,592 outputs per
runtime cover four fractional/extreme rates, multi-stage scaler/low-color
filter histories, three targets, scalar/host arithmetic, output muxers and
input/output time selection. Six R2 publication fault controls and twelve
pre-I/O invalid-rate controls accompany these comparisons. These counts are
comparison cases, not feature certification percentages.
