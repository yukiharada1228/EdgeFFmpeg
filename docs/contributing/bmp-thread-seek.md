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
This does not add input seek, output duration/stop options, filters or other BMP
features that remain unsupported.

Live Native checks cover thread expressions, selectors, replacements, AVOption
bounds, image/rawvideo/copy encoding, framecrc and binary output, negative and
subframe seek values, 25 and 30000/1001 fps, zero/limited output and seeks beyond
EOF. Actual workerd/R2 tests additionally inject cancellation, write failure and
input-object replacement during seeked output; failure must publish no result,
leave no staging data and abort the writer. Real Node launcher tests cover both
thread controls and output seeks. All references are verified against their
reviewed binary identities before and after comparisons.
