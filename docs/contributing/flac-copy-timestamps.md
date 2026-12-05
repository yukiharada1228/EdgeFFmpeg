# FLAC packet-copy timestamp preservation

The native-FLAC and framecrc packet-copy routes support `-copyts`, `-nocopyts`,
`-start_at_zero` and `-nostart_at_zero`. Each switch uses its last occurrence.
These routes require no decoder module and retain whole compressed packets.
Decoded FLAC timestamp-preservation flags have [separate evidence](flac-decode-timestamps.md).

Before seeking, the demuxer can probe the first timed packet with the same
bounded range parser and timestamp fill used by ordinary demuxing. The probe
releases its parser state before starting the actual seek or packet stream. It
records the original format start in microseconds; a failed input seek does not
replace that origin with a post-seek packet timestamp.

Without copyts, input timestamps subtract the input seek plus the format start.
With copyts, the original timestamps survive; start_at_zero subtracts the
original format start. Input recording deadlines use the corresponding clock,
including the input seek and effective format start where Native does. Output
start/deadline selection and output clock subtraction then follow the existing
whole-packet copy policy. start_at_zero without copyts does not change that
policy. An explicit output start still applies its first-packet gate.

The current-host comparisons cover 8 kHz stereo 16-bit 17/257/4097-sample
sources with known/unknown totals, plus sources whose first encoded packet
starts at sample 192 after an independent Native remux. They include negative,
fractional, end and past-end input seeks, input/output recording limits,
negative/zero/fractional output starts, frame limits, duplicate framecrc maps and
flag ordering. Complete FLAC file bytes and complete framecrc text are compared
separately on Node and actual R2/workerd, with real launcher controls.

The accepted feature report has 6,227 passing assertions: 3,088 complete FLAC
byte comparisons, 3,128 complete framecrc text comparisons, eight R2 failure
controls and three owned clock controls. Only FLAC file-byte comparisons
register audio bit-exact mode; framecrc text registers semantic coverage.
The previous seek matrix adds 2,292 passing regression assertions, and ten
existing duration/demux/remux suites add 159.

R2 cancellation, writer failure, output budget exhaustion and late source
replacement preserve the previous output and clean staging/multipart state with
the flags enabled. Original accepted-generation fencing remains in both routes.

This is finite packet-copy evidence. It does not establish decoded copyts,
copypriorss overrides, arbitrary damaged-stream clock recovery, nonseekable
transport, fastseek/index semantics, FLAC encoding or production/cross-platform
conformance.
