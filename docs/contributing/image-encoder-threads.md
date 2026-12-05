# Image output thread options

The image backends accept output `-threads` codec options for image encoding,
rawvideo encoding and stream copy. They share the integer AVOption evaluator
with decoder thread options: arithmetic, `auto`, standard constants, 0..INT_MAX
bounds checked before ties-to-even rounding, and exit codes 234 for invalid
expressions or 222 for values outside the range.

Output codec-context options are validated even during stream copy. This differs
from invalid input decoder thread values, which Native can warn about and ignore
when copying. The final output codec and the resolved codec-option dictionary
control behavior; superseded keys and unmatched audio/other-stream selectors do
not evaluate their values. Thread options are not PNG-only prediction settings
and therefore do not incorrectly prevent rawvideo or copy output.

The engines remain serial and do not create host threads from this option.
Validation introduces no thread-count-sized allocation or extra retained state.
For PNG, QOI and rawvideo, the pinned frame-thread encoder initialization limit
is 64 when `-thread_type` enables frame threading; larger counts fail with code 234 after valid AVOption evaluation. BMP,
PBM and copy do not have that frame-thread initialization restriction.
Complete Native comparisons cover all three image codecs, output codec choices,
expressions, rounding, selectors, replacements, malformed values, zero-frame
outputs, seeking beyond EOF and codec overrides. Large constant/boundary values
are exercised with non-threaded bitmap encoders; the separate 64/65/512
initialization boundaries are also checked. The pinned encoder rejects more
than 64 before creating workers.

Node and actual workerd/R2 compare exact exit codes and bytes. Failed R2 jobs
must publish no result and leave no staging residue. Separate tests invoke the
real Node launcher with verified PNG module bytes when required. The normal
Linux manifest includes these suites; platform acceptance still depends on its
source-bound terminal receipt.

The PNG, QOI, BMP and PBM paths also accept input and output `-thread_type`.
Flags use Native AVOption tokenization, unsigned 32-bit storage and the
`frame`, `slice`, `default`, `none`, `all`, `min` and `max` constants.
Repeated exact keys append values beginning with `+` or `-` before stream
selection; independently selected keys replace the canonical option.
Malformed expressions fail with 234 and invalid flag values with 222.
Disabling frame threading reduces PNG/QOI decoder private state to one slot
before memory budgeting, including for very large valid thread counts.

Invalid input thread-type options can prevent PNG/QOI stream-info decoding
while still allowing packet copying. Framecrc then reports unknown dimensions
and unknown sample aspect, even when PNG pHYs declares a ratio; rawvideo copy fails with 234. An explicit
`-aspect` uses Native rational multiplication, retaining 0/0 for unknown
dimensions instead of failing with a division-by-zero error. Invalid input
thread-count options differ because Native overrides the count while probing and can retain the dimensions.
The comparison suites cover these distinctions, output caps, selectors,
dictionary order, private decoder state, and exact output bytes in Node,
workerd/R2 and the Node launcher. Linux verification requires a receipt for
this source and the expanded 222-file manifest.

Rawvideo input now shares codec thread option parsing, including the PBM raw
encoder route. Invalid count/type values are evaluated in codec dictionary order
before the final frame-thread initialization cap. PNG input color/thread options
also retain that order. BMP failed decoder thread-type probing follows the
unknown-dimension copy behavior above. See [rawvideo thread evidence](raw-video-threads.md).
