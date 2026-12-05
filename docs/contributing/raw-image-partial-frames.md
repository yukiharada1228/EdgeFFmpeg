# Raw EOF recovery for PNG and QOI output

PNG and QOI raw input now use the raw container's explicit discard policy to
recover complete frames before a short final packet. The shared EOF policy
also used by raw/BMP/PBM output reports scoped xerror and decode-error-rate
exits after successful publication, retaining the output path in the result.
PNG image-decoder error policy remains unconnected;
[QOI header-error recovery](qoi-decoder-errors.md) is handled separately.

Declared raw input with no complete frame still initializes output parameters.
A bounded zero-filled parameter probe supplies the existing format/filter
planner; the real packet iterator remains exhausted and no image is encoded
from this probe. Native empty output and framecrc headers therefore survive
empty input and a wholly corrupt input packet. Input and output geometry,
format negotiation and resource limits remain checked.

Empty input retains the declared demux clock. A corrupt raw packet initializes
the decoder clock even when no frame succeeds, so a forced input rate affects
that header. Output rate overrides do not replace this empty-stream fallback.
This distinction also fixes the corresponding forced-input partial raw/BMP/PBM
path. MONOW-to-PNG format selection now chooses MONOB, matching Native.

Finite Native Node/workerd/R2 comparisons cover four raw sources (gray, RGB24,
YUV420P, MONOW), zero/one/two complete frames, clean input and two short tails,
PNG/QOI output, default/xerror/zero/one/negative/NaN error-rate controls, a scale
chain and framecrc/image2pipe. The launcher covers the gray matrix. Clock
controls cover PNG/QOI/raw/copy/BMP/PBM, zero/one complete frames, clean/short
input, declared 30000/1001 and forced 30/50 input rates, output rate overrides
and both muxers across all three runtimes.

PNG comparisons require the reviewed encoder auxiliary profile with identity
checks before and after. Node uses the trusted zlib Wasm module; actual workerd
compiles the same trusted fixture and has no Node/native fallback. R2
write/cancel/source-change/replacement controls must leave no published output,
commit or staged residue. An intentional post-publication EOF error is kept
distinct from these storage/cancellation failures.

This extends the finite EOF scope in [raw partial frames](raw-partial-frames.md).
Scheduler-dependent early-stop read-ahead, general malformed/read-error policy,
image decoder errors, arbitrary metadata/color contexts, complex/checkpoint
recovery and production/cross-platform certification remain incomplete.
