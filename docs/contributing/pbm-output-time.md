# PBM-source output time selection

The ordinary PBM decoder now accepts output `-ss`, `-t` and `-to` while encoding
to rawvideo or PBM. They compose with output rate/mode/encoder-clock selection,
frame limits, bitexact headers and rawvideo/framecrc/image2pipe muxing. The shared
time parser keeps `-t` precedence over `-to` and rejects invalid ranges before
input or output is opened.

Output trim follows filtering. Valid frames before the seek boundary still
advance the filter/scaler contexts, retaining their history. Start and filter
duration are rounded in the source clock using the pinned trim behavior;
duration starts at the first selected frame. The synchronizer subtracts the
requested output offset separately. Its encoder deadline and output frame limit
then clip emitted copies. A positive duration rounded to zero source ticks does
not disable the encoder's duration limit, and a zero duration emits no packets.

The decoder retains its existing bounded read-ahead and recovery accounting.
Once an output limit ends processing, further reads are fenced at the already
buffered boundary; cached decoder errors retain their established handling.
Source generation is revalidated before final publication. Failure/cancellation
aborts the output, and active filter/resize/sync state is disposed.

A header cannot always be finalized when the first valid input frame is decoded.
If output seeking excludes all frames, Native never initializes the requested
encoder clock and uses the input-clock fallback. The adapter writes the header
lazily when the first output packet is emitted, or at completion using whether
any valid frame passed the output seek boundary. Zero-frame/zero-duration limits
still distinguish a reachable encoder initialization from seek-beyond-EOF.
This also covers all-invalid streams and xerror before the seek boundary.

Input-side PBM seeking/duration, decoder-rate overrides, global timestamp flags
and streamcopy time selection remain explicitly unsupported. This change does
not add temporal/nonlinear checkpoint state, compressed video state or measured
production conformance. See [pbm-input-sync.md](pbm-input-sync.md) for output
synchronization and recovery scope.

Verification adds 31 contracts and matches 1,590 complete Native files/statuses
per Node and workerd/R2 runtime. Three output targets, fifteen time selections,
scalar/host arithmetic, three muxers and four extra source clocks are covered,
along with damaged/gapped/truncated/all-invalid streams, xerror and six R2
publication fault controls. The combined run passes 220 assertions, including
189 existing synchronization/recovery/error-rate controls. Full npm run check
passes 3,099 unit tests in 293 files (eleven platform cases not applicable), plus
all four type configurations, declarations, lint and package boundaries.

Input-side t/to duration is now supported separately; see
[pbm-input-duration.md](pbm-input-duration.md). Input ss seeking still needs the
characterized demuxer-specific implementation.
