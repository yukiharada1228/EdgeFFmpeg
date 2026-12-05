# Image command filter initialization

PNG, QOI, PBM and BMP now share the command-boundary filter compiler. It preserves
Native initialization exit statuses carried by the filter parser: malformed
values use 234, while unknown options on option-free filters use 8. Combining a
filter with stream copy is rejected with 234 before media I/O. Successful filter
compilation uses the same planner and frame processing as before.

The positive controls exposed a separate PBM decode issue: when no output pixel
format was requested, the backend forced filtered rawvideo back into monow.
It now resolves the filter's natural format before fixing the output layout.
Explicit pixel formats and the PBM encoder still constrain their negotiated
output; changing-dimension reconfiguration keeps the resolved format.

Live pinned Native comparisons cover all four image decoders, image/raw/copy
output, zero and nonzero frame limits, null/flip/transpose/negate/scale/gray
filters, full binary output and raw framecrc. Actual workerd/R2 and the actual
Node launcher run the same cases. Invalid requests must publish no output or
staging object, and unit checks require rejection before virtual I/O.

This is scoped initialization-error parity for the supported linear filters;
general option and diagnostic parity remains unfinished.
