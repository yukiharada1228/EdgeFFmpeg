# PNG decoder color behavior

Work is in progress on the PNG color decoder. `decodePng` now reads cICP,
sRGB, cHRM and gAMA into owned numeric frame metadata. `inspectPngColor` exposes
bounded header inspection and a value-only `PngColorState` containing propagated
primaries/transfer plus a signed worker gamma. Inspection validates framing,
CRC and declared packet/chunk limits; it does not validate pixels or IDAT data.
`PngOptions.colorState` supplies prior state without mutating it. Defaults are
unspecified primaries/transfer, RGB matrix and full range. The command backend
keeps gamma per logical decoder worker and propagates codec primaries/transfer
between frames, including output selection and scalar filtering.

The encoder accepts the decoded gamma dictionary and color-space annotation;
these annotations do not request pixel conversion or override its RGB matrix.
ICC profile inflation/side data remain unimplemented. The command backend now
supports the [codec color options](png-color-options.md).
The two ICC characterization fixtures are explicitly excluded from the new
EdgeFFmpeg byte comparisons; the Native-only characterization retains them.

The original decoder matrix now has **903 passing tests** across Node and R2,
including all fifteen conversion/resize groups. The monochrome color-map gap
is resolved by computing Native relative-colorimetric LUT vertices on demand.
A virtual RGBA64 reader avoids both a full 65-cubed LUT and an expanded input
frame. Additional tests cover 56 primary/transfer combinations and RGB, palette
and YUV resize output with both monochrome polarities. The CMS implementation
currently serves monochrome endpoints; general RGB CMS is not certified.

The expanded palette-sequence matrix now has **60 passing tests**. Raw input
matrix/range changes recreate the linear graph, while numeric scaler color
changes reset individual conversion stages. This resolves both the previous
configuration-change rejections and the RGB/PQ palette byte differences. The
filter checkpoint codec `linear-video-filter-v2` saves each stage's local frame
count separately from total execution progress, plus raw input matrix/range.
Restore validates local counters against both the global position and nested
state before adopting any stage; older graph snapshots are rejected.

Twelve new Native checkpoint cases cover six changing-color sequences and two
filter chains, including a chain with two independent palette conversions.
Each case resumes at seven boundaries in Node and after workerd restart with
state/prefix blobs persisted in R2. Decoder state is rebuilt from the immutable
input in these tests; the handoff covers filter state. Input seek comparisons
use a real Native input file, matching the Edge readAt/R2 handles. A Native
stdin pipe is not an input-seek oracle. General ICC side data remains outside this decoder phase; CLI option behavior
is covered separately by the [color option matrix](png-color-options.md).

The combined decoder, monochrome CMS and filter-checkpoint suite now passes
**1,649 tests with no skips**. It includes 600 distinct input-seek groups across
two transports, five seek values, six color sequences and five decoder thread
counts, each comparing both null filtering and scaled palette output.

Reserved characteristics rejected by Native scaling are checked for rejection
and transactional cleanup, without exact diagnostic/exit-code parity claims.

Dither checkpoints now bind primaries and transfer, with implementation marker
`default-low-color-v3`; older snapshots are rejected. State planners without
metadata conservatively reserve monochrome CMS scratch. Supplying known frame
metadata retains the smaller bound when mapping is unnecessary. Unmapped
monochrome conversion still accepts its original minimal runtime state budget.

Run `node tools/differential-runner/png-color/characterize.mjs` from the
repository root with a reviewed PNG filter reference available. The tool verifies
that profile before and after execution and binds its report to the complete
source snapshot. It has no system-FFmpeg fallback and does not change any pins.
The report is `.build/png-color-characterize.json`.

The matrix runs 968 Native commands (484 FFmpeg/ffprobe pairs): 389 individual
PNG cases, six 35-frame sequences with five decoder thread counts and three
output selections (90 pairs), and five raw-input/output-option controls. Explicit
thread counts are 1, 2, 3, 8 and 16. Selection controls use output starts 0.04 and
0.64 seconds at the default 25 fps. The tool checks all process results and exact
input/output frame counts. `probeInputFrames` always describes the full input;
`images` describes the selected/transcoded output. Input/output hashes, color
chunk bodies, frame color fields, gamma dictionary tags, warnings, source
identity and the verified reference metadata are retained. This is Native
characterization, not an EdgeFFmpeg compatibility report.

The observations agree with pinned `populate_avctx_color_fields`,
`clear_frame_metadata` and PNG chunk handlers in `libavcodec/pngdec.c`, generic
context propagation in `libavcodec/pthread_frame.c`, and the primary/gamma tables
in `libavutil/csp.c`:

- Untagged PNG frames have RGB matrix and full range. Primaries and transfer can
  retain codec context values from previous frames. A valid cICP unspecified
  value 2 explicitly resets the corresponding field; out-of-range byte values
  leave the prior codec value unchanged. Invalid cICP range becomes unspecified.
- cICP takes precedence over sRGB and cHRM. Recognized cHRM values use the first
  matching primary table entry, so SMPTE240M coordinates resolve to SMPTE170M.
  The chromaticity tolerance is a strict summed rational distance below 1/1000.
- sRGB ignores the intent byte, including an empty intent payload. cICP short
  payloads read missing bytes as zero; a gAMA payload shorter than four bytes
  reads a zero integer. These are observed Native recovery behaviors, not PNG
  format validity guarantees.
- gAMA identifies gamma 2.2, 2.8, 2.6 and linear only within the strict Native
  tolerance windows. Its dictionary tag retains a signed integer over 100000,
  including negative values from unsigned chunk words above INT32_MAX.
- Color properties are assigned at the first IDAT. A later gAMA changes the
  frame's gamma dictionary tag but does not change that frame's transfer. It
  persists in that decoder worker and affects a later reuse of the same slot.
  A sequence with a late linear tag changes transfer at frame 1/2/3/8/16 for the
  corresponding thread count. Other worker slots receive propagated codec
  fields; per-worker gamma can subsequently override them again.
- ICC/sRGB combinations also depend on initial stream probing and retained
  codec properties. Recognizing chunk priority alone is insufficient. ICC side
  data preservation, bounded profile inflation and encoder propagation still
  require implementation and tests.
- In the raw-input controls, output `-color_trc`, `-color_primaries` and
  `-color_range` do not replace the frame color fields used by PNG encoding.
  Input transfer tags do affect those frame fields. The PNG command path must
  model the option positions separately.

The encoder frame API now accepts numeric primary/transfer value 0. Unlike the
rawvideo input AVOption (whose minimum is 1), Native's PNG decoder can produce
reserved enum 0 from cICP. Ten wire formats and three reserved-zero profiles
compare 30 complete Native outputs in each Node/R2 runtime. Native receives a
literal cICP fixture and decodes it before encoding; the zero tags do not pass
through rawvideo AVOptions. This closes an encoder prerequisite for color
decoding. Decoder behavior and CLI color options have separate matrices above.

The normal Linux integration manifest includes these decoder, monochrome CMS,
filter-checkpoint and linear-state controls (144 files in the combined PNG/QOI
manifest). The reviewed filter pin makes these Native comparisons executable
on Linux. Their current Linux results still require a complete source-bound
normal integration receipt; a reviewed oracle alone does not establish them.
