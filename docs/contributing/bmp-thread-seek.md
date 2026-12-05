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
frames, and invalid or negative duration values fail before I/O. Input timing is described below. Linear filters and final output scaling are
now connected; see [BMP filters](bmp-filters.md). Other BMP features remain
separate work.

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
Indexed bmp_pipe input is described below.

BMP also accepts `-copyts`, `-start_at_zero` and their negative forms through the
shared ordered timestamp-option resolver. Copy preserves packet timestamps before
output offsets, while decode input selection uses the requested source start.
Input duration and packet-copy deadlines retain the pinned Native signed-clock
behavior. Timestamp flags activate the bounded encoder synchronization path even
when no seek option is present; its retained payload is included in preflight.

Four flag configurations extend the 900 input-time cases into 3,600 Native
comparisons per Node/workerd runtime, including flag reversal, zero and small
durations, input/output seeks, two rates, three codecs and binary/framecrc output.
Actual Node launcher checks and four R2 rollback controls supplement that scope.

BMP now accepts explicit `bmp_pipe` with the default BMP decoder and automatic
signature detection when no format is declared. Automatic dispatch retains the
exact reader accepted during probing, including across indexed replay.
`bmp_pipe` seeking uses Native generic-index semantics: the first parsed packet
has a known byte position and can replay from the beginning; later packet
positions are unknown after the parser flush, so those seeks end at EOF with a
warning. Negative targets without an index entry retain the failed-seek parser
position. Replay remains paged and bounded.

Native regular-file comparisons cover explicit codec, default decoder and
fully automatic input, plus copyts/start-at-zero composition. Actual workerd/R2,
Node launcher and failed-publication controls use the same input scenarios.
The existing strict source/reference checks and finite framing limits apply.

Additional 127x97 frames exceed 32 KiB each, exercising the indexed seek and
replay paths across normal Native I/O block sizes in all three runtimes.

Both declared BMP input formats also snapshot the accepted source size and bind
its read/probe callbacks before invoking provider code. Initial probing, indexed
replay and the final generation fence retain those capabilities even if the
provider object replaces its fields during a callback. This preserves generation
checks inside the original reader. Native comparisons cover callback replacement
at initial probing and at media reads for copy, rawvideo and BMP output.
