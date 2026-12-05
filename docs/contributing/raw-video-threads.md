# Rawvideo codec thread options

The finite rawvideo command path accepts decoder and output `-threads` and
`-thread_type`, including raw input encoded as PBM. It uses the same scoped
AVOption dictionary and expression rules as the image backends. Exact-key
replacement and flag append happen before single-video stream selection.
Unmatched options do not evaluate their values. The final selected output codec
controls whether decoder errors can be warnings during packet copying.

Thread count expressions use Native integer bounds and ties-to-even rounding.
Thread type uses Native unsigned32 flags with frame/slice constants and leading
plus/minus composition. The rawvideo decoder has no frame-thread private state;
large valid counts therefore introduce no count-sized allocation. Execution is
serial. Input errors are fatal when decoding, while copy can ignore them because
the raw demuxer already supplies dimensions. Output options are validated even
for copy. With frame threading enabled, rawvideo encoding rejects counts above
64 before allocation; slice/none and non-frame PBM/copy contexts only apply the
AVOption range checks. The initialization limit also applies to the tested
zero-frame and seek-beyond-EOF outputs.

Invalid values follow Native codec dictionary order. Thread counts are evaluated
when encountered; the frame encoder limit uses the final codec and thread-type
mask after option application. PNG, QOI, PBM and BMP now use that same ordering.
PNG input count/type/color evaluation also retains the resolved dictionary order.

Invalid BMP decoder thread type can prevent stream-info decoding without
preventing packet copying. Framecrc then reports unknown dimensions, rawvideo
copy fails with 234, and image2pipe preserves the packets. Invalid decoder thread
counts differ because Native overrides the count during probing and retains the
metadata. Explicit aspect over unknown copy dimensions retains 0/0. These cases
are compared with PNG/QOI and normal bitmap copy controls.

The rawvideo suites compare complete Native status and bytes in Node, actual
workerd/R2 and the real Node launcher. R2 write failure and cancellation controls
check that no output or staging objects remain. Unit controls check pre-I/O
validation, final codec selection and the absence of count-sized state. The
normal Linux manifest includes these suites; terminal verification of the exact
source and reference pins remains required before platform acceptance.

These options do not establish general AVOption, malformed-input, metadata,
complex-graph or production resource conformance.
