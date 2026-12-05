# Decoded FLAC timestamp preservation

The decoded FLAC backend supports copyts/nocopyts and
start_at_zero/nostart_at_zero, using the last occurrence of each switch. The
original format start is probed before input seeking with bounded packet-parser
state. The trusted decoder still receives the original metadata prefix and the
selected compressed tail; a failed seek remains an empty tail.

Accurate input seeking selects samples at the absolute target, independently of
the timestamp offset applied to those samples. Default timestamps subtract the
requested seek plus original format start. copyts preserves original timestamps;
start_at_zero with copyts subtracts only the format start. The bridge accepts a
nonzero first codec sample position and validates subsequent continuity.
[Terminal packet decoding](flac-final-packet.md) now reconciles that position
with parser time and treats nominal STREAMINFO totals as advisory at physical EOF. Both decode passes compare the original format
start as part of their metadata identity.

Input recording trim precedes user filtering and output recording trim follows
the negotiated conversion stages. Existing explicit-zero versus omitted output
start rules, frame-boundary recording gates and bounded resampler flushing are
retained. When automatic format/rate conversion is negotiated before the input
trim, FIR receives the whole reached preroll and accurate seek trimming follows
that conversion. Its start is rescaled directly from microseconds in the new
rate: 63 microseconds at 16 kHz rounds to one sample, rather than first rounding
at 8 kHz and doubling to two samples. framecrc exposes the selected sample timestamps; raw PCM/WAV/AIFF/AU
muxers retain the sample sequence and normalize their contiguous packet origin.

The Native comparison matrix covers 8 kHz stereo 16-bit sources of 17, 257 and
4097 samples with known/unknown totals, sample-192-origin Native remuxes, and
24-bit controls with original and sample-192 starts. Signed/fractional/end/past-end input seeks, flag omission
and ordering, input/output duration/stop, explicit and negative output starts,
volume, mono remix, scalar 16 kHz/11,025 Hz rate conversion, aformat, finite padding, reframing
and frame limits are composed within the existing supported filter policies.
Node, actual R2/workerd and the real launcher compare complete Native files.
Only complete PCM/container output bytes establish audio bit equality;
framecrc text establishes timestamp/duration/size/checksum semantics.

The accepted report contains 6,504 passing assertions: 5,480 complete PCM/audio
container byte comparisons, 1,016 complete framecrc text comparisons and eight
R2 failure controls. This includes eight retained positive input-seek corpus
rows whose former unsupported-command assertions now compare Native bytes.
The current main matrix itself contains 6,488 comparisons; another 2,453
existing seek/rate assertions pass with the same default test timeouts.

Cancellation, writer failure, output-budget exhaustion and late accepted-source
replacement with the flags enabled preserve previous R2 output and leave no
staging/multipart residue. A metadata-only failed-seek output still revalidates
the original accepted source generation before publication.

The standalone time resolver and duration-only copy helper cannot establish an
original source clock and explicitly reject unresolved timestamp flags. The
backend resolves that clock before using the ordinal trim helper. General
damaged-stream/AVIO recovery, nonseekable input, arbitrary timestamp gaps or
filter scheduling, compressed encoding, production and cross-platform
conformance remain unfinished.
