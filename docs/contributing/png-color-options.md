# PNG codec color options

The PNG command backend accepts `-color_primaries`, `-color_trc`, `-colorspace`
and `-color_range` on input and output. It uses the pinned AVCodecContext alias
names, signed-int upper bound, AVOption constants and bounded expressions.
Primaries/transfer have a minimum of 1; matrix/range have a minimum of 0.
Range checks precede ties-to-even integer rounding. Decoder-produced reserved
zero and opaque integer tags remain valid frame API values. PNG's cICP bytes
truncate integer primaries/transfer to eight bits, matching Native; recognized
cHRM/gAMA records still depend on the full integer value.

Matching video selectors and dictionary replacement follow the single-video
command model. Unmatched audio/index/metadata selectors do not parse their
values. Exact-key replacement swaps dictionary entries before stream matching,
so repeated aliases need not behave like a simple last textual assignment.

Input options seed raw frame properties and PNG decoder primaries/transfer.
PNG chunks and worker gamma then apply their normal precedence. PNG decoding
still establishes RGB matrix/full range itself. Output options are validated
and constrain output matrix/range negotiation; they do not simply replace PNG
frame color tags. When encoding, invalid output matrix/range selections fail before publication.
During stream copy, decoder-option errors remain nonfatal warnings as observed
in Native; invalid selectors and output option values still fail. Copied packet
bytes remain unchanged.

The current Node and actual workerd/R2 matrix compares 1,207 cases per runtime:
aliases, integer bounds and holes, numeric expressions, selectors, repeated
options, PNG chunk priority, combined tags, gray/YUV conversions and stream copy.
It checks complete output bytes and Native exit status, plus zero publication
and staging cleanup on failure. It does not assert exact diagnostic text or
warning counts. General color conversion/CMS and ICC support remain separate.

Run `node tools/differential-runner/png-color-options/characterize.mjs` to produce
`.build/png-color-options-characterize.json`. This Native-only investigation
binds all observations to source snapshots and the independently reviewed PNG
filter reference, reverified after execution. It is not an EdgeFFmpeg conformance
receipt or a system-FFmpeg fallback. The current 1,207-command investigation
observed 961 accepted and 246 rejected commands.

The normal Linux manifest now includes both option comparison files and a
bootstrap recovery regression (144 combined PNG/QOI test files). The previous
141-file attempt failed before test execution because two preparation steps
archived the same regenerated zlib directory to the same backup path. Bootstrap
now preserves each generation under a distinct backup name. A new normal run
checks the fix and these option cases against the reviewed Linux references.
