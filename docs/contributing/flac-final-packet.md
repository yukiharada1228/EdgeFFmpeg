# Decoding retained FLAC terminal packets

A Native FLAC streamcopy can retain only the final short packet while preserving
original STREAMINFO sample totals and MD5. The ordinary parser gives that lone
packet a zero DTS when no following header establishes a codec timestamp. Its
coded sample number is still nonzero. An explicit input seek, including zero,
still follows Native lookup: failure to establish a timestamp leaves packet
input at EOF instead of restarting at the packet. This input previously failed the plain
backend's zero-origin and declared-total checks.

All decoded CLI outputs now use the existing bounded count/encode pipeline.
Two decoder passes run sequentially, never sharing two live Wasm reservations.
An explicit zero frame limit never pulls decoded audio, so it reuses the first
pass's validated metadata and allocates only one decoder.
Finite output headers use the actual selected sample count instead of assuming
that STREAMINFO's nominal total equals the available decoded samples. Original
metadata remains available and is compared between passes; it is not rewritten
into a fabricated header.

The audio bridge establishes its first sample clock from the original parser
start, or the selected Native seek DTS. It retains a constant offset to the
independent decoder's coded sample positions and checks subsequent continuity.
The nominal STREAMINFO total is advisory at physical EOF. This also supports
otherwise valid sources whose nominal total is too small or too large. General
missing-frame/discontinuous recovery remains outside this finite scope.

Packed source chunks also account for the widest downstream conversion sample.
For example, stereo s32-to-f64 conversion with a 128-byte buffer splits the
source before conversion so each output chunk fits. Framecrc and nonzero frame limits
still require Native frame boundaries to fit; they are refused rather than
silently acquiring different packet boundaries. Zero-frame output needs no
decoded packet boundary, including an output-rate change.

Pinned Native comparisons cover stereo 16/24-bit 8 kHz originals and streamcopy
retained last-one/last-two packets, known/unknown totals, finite under/overstated
STREAMINFO totals, and small complete controls. The matrix composes absent,
negative, zero, fractional, in-range and past-end input seeks with output starts,
recording time, volume, frame limits, padding, scalar rate conversion, aformat
and timestamp flags. Node, actual R2/workerd and real launchers compare complete
output bytes or complete framecrc text. Controls with nominal totals below or above the actual size use absent
or zero input seeks and finite output windows; arbitrary seek interactions
with contradictory headers remain unproven. Only PCM/container bytes establish the
audio bit-exact mode; framecrc checksums establish semantic coverage.

The accepted feature report has 5,992 passing assertions: 4,948 complete
PCM/container byte comparisons, 1,036 complete framecrc text comparisons and
eight R2 failure controls. Its 26 real launcher checks are included in those
Native comparisons. The comparisons include Node/R2 float64 cases with a 128-byte buffer and four
zero-frame header checks at unchanged/changed output rates.
Existing decoded CLI and timestamp regression suites add 6,518 passing
assertions. An existing RF64-sized nominal-total regression now compares fresh
pinned Native finite RIFF bytes; RF64 encoding itself remains unsupported.

R2 cancellation, write failure, output-budget exhaustion and late source
replacement preserve previous WAV/framecrc output and leave no staging or
multipart residue, including a fully read terminal packet before the final
accepted-generation fence.

This does not establish arbitrary malformed-input/AVIO/error-policy parity,
nonseekable input, timestamp discontinuity repair, arbitrary filter scheduling,
FLAC encoding, cross-platform conformance or production certification.
