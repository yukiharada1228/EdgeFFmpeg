# Complex graph filter thread profiles

The rawvideo single-source complex runner and multi-source replay runner now
carry `-filter_complex_threads` into graph negotiation and execution. The
option is registered as a global integer. Unlike `-filter_threads`, each
occurrence is parsed eagerly with the pinned `av_strtod` grammar, double
precision and signed 32-bit integer limits. Invalid earlier values cannot be
overwritten. Simple raw/image/checkpoint paths accept and ignore valid complex
counts; complex graphs ignore simple thread strings. Zero selects the reviewed
16-thread arithmetic profile, without allocating host threads.

The pinned Native reference aborts with a slicethread assertion when the final
complex count is negative. The implementation explicitly refuses that region;
this refusal is not Native byte/status equivalence. A negative integer can
still be overwritten by a later valid count before graph setup.

Finite Native comparisons cover YUV420P/YUVA420P/YUV422P to four RGB/BGR444
layouts, 16×18 geometry, profiles 1/2/4/16, scalar/default arithmetic, a format
and flip chain, split/format/hstack branches and passthrough output timing.
Node, actual workerd/R2 and launcher compare full output bytes and status.
Option controls cover SI/binary/byte suffixes, hexadecimal and whitespace,
fractional and out-of-range rejection, overwritten invalid values and the
independence of the two global settings.

R2 faults retain write/cancel/commit and source change/replacement controls.
These exposed a missing final accepted-generation check in the single-source
complex runner. Both runners now revalidate bound accepted inputs after muxing
and before publication, including same-content replacement. Empty inputs
retain their zero-payload-read behavior.

General automatic threading, other codecs/graphs/interpolation/color contexts,
negative Native process-abort parity and production/cross-platform acceptance
remain incomplete.
