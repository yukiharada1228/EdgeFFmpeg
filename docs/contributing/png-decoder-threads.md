# PNG decoder thread AVOptions

PNG decoder `-threads` now uses the shared integer AVOption expression evaluator.
It accepts arithmetic, constants such as `auto`, fractional values with
Native ties-to-even rounding, and the declared 0..INT_MAX range. The earlier
literal-only 512-count restriction no longer defines input AVOption validity.
The automatic worker profile remains a separate bounded runtime configuration.

PNG's retained worker state consumes five bytes per logical slot: one byte for
significant precision and four for private gamma. These bytes are included in
resident preflight before opening media. Stream copy and rawvideo input allocate
no PNG worker state. A large but valid count can therefore fail the configured
resource budget without attempting to create host threads or allocate an
unbounded array.

Invalid decoder thread values are warnings during stream copy, as in Native.
The final matching output codec decides whether a request is a copy; an earlier
copy option superseded by PNG encoding must not suppress decoder thread or color
errors. Malformed stream selectors still fail before decoder initialization.

The live suites compare exact exit codes and complete bytes for expressions,
rounding, replaced/unmatched selectors, invalid values, rawvideo/PNG/copy output,
private gamma sequences, input/output seeking and automatic worker profiles.
They use regular Native files for seekable virtual sources. Separate workerd/R2
and real-launcher checks exercise the same behavior, while unit controls reject
state allocations exceeding the resident budget before media I/O. Existing
PNG precision tests now use genuine out-of-range/unevaluable inputs rather than
assuming that 513 or 1.5 are invalid AVOption values.

Output `-threads` options also use the shared evaluator; unlike input decoder
options, invalid output values are fatal even during stream copy. See
`image-encoder-threads.md` for the separate output-context comparisons.
