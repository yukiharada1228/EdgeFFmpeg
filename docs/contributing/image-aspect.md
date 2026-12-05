# Output display aspect

The finite PNG, QOI, PBM, BMP and rawvideo command paths accept output
`-aspect` and matching single-video stream selectors. The last matching option
wins before its string is evaluated; unmatched audio, other-stream and absent
metadata selectors do not evaluate their values. Malformed selectors and ratios
fail with status 234 before file access for explicitly declared inputs.

The shared parser follows the pinned `av_parse_ratio` call in
`fftools/ffmpeg_mux_init.c`: integer colon ratios use the signed32 fields of
Native's LP64 scanner; other values use the expression evaluator and `av_d2q`.
Both reduce the display ratio to a maximum numerator/denominator of 255.
Positive decimal values, division, arithmetic, standard constants and functions
are accepted. Zero, negative, nonfinite and malformed ratios fail. Leading C
whitespace is accepted, while trailing whitespace after a colon ratio prevents
the integer scanner from matching, just as in Native.

The output sample aspect multiplies the display ratio by output height/width,
using bounded `av_mul_q` reduction. Filtered dimensions are used after resizing
or transposition. Encoders discard ratios that make a scaled dimension zero;
stream copy retains them. Unknown copy dimensions retain 0/0 for an explicit
display ratio. PNG writes applicable physical-aspect metadata; QOI, PBM and raw
packet bytes carry no new aspect field, while framecrc records the codec ratio.

The tests compare full Native status and bytes for encoded, raw and copy output,
flags and expressions, selectors and replacements, automatic/explicit image
input, raw input to PNG/QOI/PBM, empty output, seeking, filtering and rawvideo
clock composition. The PNG metadata-worker configuration in the comparison
harness matches Native's host profile. Node, actual workerd/R2 and the real Node
launcher are separate checks, with staging and publication assertions on R2.
BMP and rawvideo can also emit rawvideo packets to image2pipe, as Native does.

These are scoped implementations. General image patterns, arbitrary metadata,
complex image graphs and full production/resource conformance remain unfinished.
The normal Linux manifest includes the suites; acceptance requires a terminal
receipt for the exact source, manifest and reference identities.
