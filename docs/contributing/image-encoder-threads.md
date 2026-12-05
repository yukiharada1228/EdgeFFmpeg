# PNG, QOI and PBM output thread options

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
Complete Native comparisons cover all three image codecs, output codec choices,
expressions, rounding, selectors, replacements, malformed values, zero-frame
outputs, seeking beyond EOF and codec overrides. Large constant/boundary values
are exercised with PBM's non-threaded Native encoder, rather than asking Native
to create an excessive number of OS threads.

Node and actual workerd/R2 compare exact exit codes and bytes. Failed R2 jobs
must publish no result and leave no staging residue. Separate tests invoke the
real Node launcher with verified PNG module bytes when required. The normal
Linux manifest includes these suites; platform acceptance still depends on its
source-bound terminal receipt.
