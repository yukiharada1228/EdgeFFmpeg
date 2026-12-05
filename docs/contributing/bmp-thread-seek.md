# BMP thread options and output seeking

The BMP backend now accepts input and output `-threads` AVOptions through the
shared expression/dictionary/stream-selector implementation. BMP decoding and
encoding are not frame-threaded in the pinned Native build, so valid counts do
not allocate logical worker arrays or host threads. Invalid input counts can be
warnings during stream copy; invalid output context values remain fatal even
for copy. Rawvideo output also enforces the pinned 64-worker encoder-init cap,
which is separate from the integer AVOption's 0..INT_MAX range.

Output `-ss` now trims BMP streams. Copy compares packet timestamps in
microseconds, preserving the residual packet offset after subtracting the seek.
Decoded output uses the shared video encoder synchronization logic, with the
muxer-appropriate startup and timestamp rounding behavior. Input position and
emitted-frame count are separate so skipped frames do not reuse the first
frame, and frame limits count actual output. The decoder still validates skipped
frames. Sync retention/conversion buffers are included in resident preflight;
malformed times and insufficient synchronization budgets fail before media I/O.
Output `-t` and `-to` also constrain decoded and copied output. Decoded
selection follows the source-frame rounding and output-clock deadline rules; copy
uses packet timestamps. `-t` takes precedence over `-to`, zero duration emits no
frames, and invalid or negative duration values fail before I/O. Input timing is described below; filters and other BMP features remain
unsupported.

Live Native checks cover thread expressions, selectors, replacements, AVOption
bounds, image/rawvideo/copy encoding, framecrc and binary output, negative and
subframe seek values, 25 and 30000/1001 fps, zero/limited output and seeks beyond
EOF. Actual workerd/R2 tests additionally inject cancellation, write failure and
input-object replacement during seeked output; failure must publish no result,
leave no staging data and abort the writer. Real Node launcher tests cover both
thread controls and output seeks. All references are verified against their
reviewed binary identities before and after comparisons.

Duration checks compare both rates, signed and subframe starts, tiny/zero/long
limits, stop-before-start errors, repeated options and duration/stop precedence.
They run against the pinned Native reference in Node and workerd/R2, with
additional actual Node launcher comparisons.

Input `-ss`, `-t` and `-to` now compose with output selection. Native image2pipe
has no usable seek index: seeking flushes and consumes through the first packet
after the target before continuing. The backend reproduces this failed-seek
position with bounded replay and reports a warning; it retains probed metadata
even when the resulting iterator is empty. Input offsets are applied before
output selection. Decode and packet-copy input duration boundaries follow their
respective Native rules. Zero decoded input duration remains an inactive limit,
whereas zero copy duration stops at the packet deadline.

Comparisons use regular-file Native inputs to match random-access virtual I/O,
including negative, zero, subframe and beyond-EOF seeks, input/output timing
composition, stop/duration precedence and invalid requests. Node, actual
workerd/R2, actual Node launcher and transactional fault controls are covered.
Timestamp-preservation flags and indexed bmp_pipe input are not added here.
