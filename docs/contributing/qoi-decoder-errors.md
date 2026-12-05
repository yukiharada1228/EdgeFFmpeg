# QOI decoder header errors

Declared QOI image streams now recover after packets that Native rejects for
minimum packet length, color-space byte, dimensions or channel count. Framing
still follows the QOI end marker and keeps EOF tails. The bounded header gate
uses Native's validation order and retains its error distinction: xerror gives
234 for invalid dimensions and 183 for invalid packet/space/channels.
Resource failures and owned raster refusals are not converted into soft errors.

Decoded output uses the existing timestamp synchronizer even without explicit
clock options. VFR framecrc output retains packet timestamp gaps; CFR sinks
repeat the appropriate preceding frame when later good frames establish a gap.
Good frames have distinct RGB/RGBA samples in the tests. Failed packets also
advance decoder worker context, and linear transfer state is updated only when
Native reaches that header field. Explicit 1/2/16 decoder-thread profiles cover
both leading failures and failures followed by enough frames to reuse a slot.

Successful frames remain published on EOF error-rate exits. The threshold uses
the shared Native float32 option parser and failed/(successful+failed) count.
If every frame fails, Native still creates an empty output file; its exit is
69 when the error rate exceeds the threshold, otherwise 183 because no encoder
format was established. Native xerror codes take precedence. The API retains
the published path and the launcher retains that empty file as Native does.
A truly empty declared image input is different: it returns 234 without
creating output. Storage, cancellation and source-generation failures abort
staging instead.

Streamcopy retains all original packets and ignores decoder error policy.
Its stream-info dimensions include partial header updates before channel
rejection and look ahead to a usable header, without buffering the stream.
The scan has the Native default 5 MB probesize byte cap. General probe-duration
and seek-boundary behavior is not certified by this finite extension.

Native Node, actual workerd/R2 and launcher comparisons include failures alone,
before/between/after valid frames, mixed invalid header fields, RGB and RGBA,
raw/QOI/copy output, framecrc/image2pipe, xerror and error-rate controls, and
linear context reuse. The launcher compares actual Native and Edge file
existence, bytes and status, including zero-byte error outputs. R2 fault
controls cover normal recovery and the empty error-output path. Resource and
truncated-raster controls retain transactional owned-API refusals and do not
claim Native parity for undefined pixel tails. Bundles have no Node/native
runtime fallback; the reference identity is checked before and after.

Undefined/truncated raster semantics, general decode/probe/seek
and frame-limit error ordering, arbitrary filter/color/metadata composition,
general PNG image decode errors and production/cross-platform certification remain
incomplete. Existing valid QOI CLI/color/clock/seek regressions stay enabled.

## Deterministic Native packet framing

The CLI now selects the codec's explicit `nativeFraming` decode option. Native
skips the four-byte signature, does not validate an end marker, and ignores
remaining payload/run count once the requested raster is complete. The strict
owned-packet API still requires canonical framing by default.

The compatibility path preserves the Native minimum packet size of 20 bytes
and only reads a new opcode when more than four bytes remain. A literal can
consume those last four bytes; a pending run can finish without another opcode.
Every visible pixel must still be written. If Native would return undefined tail
pixels after its read gate closes, Edge refuses the packet and aborts staging.
No uninitialized or manufactured tail is exposed. Frame, packet, resident and
cancellation limits apply in both modes.

Finite RGB/RGBA comparisons cover ignored signatures, wrong/short/absent marker
bytes, literals consuming the packet tail, extra payload, complete and overlong
runs, raw/QOI/copy output and both framecrc/image2pipe sinks. Node, actual
workerd/R2 and the real launcher compare full bytes/status/publication; launcher
checks actual Native file existence. R2 write/cancel/commit/source-change/replace
controls abort staging. Strict API and the exact four-byte refusal boundary have
separate owned unit controls. These cases do not certify arbitrary concatenated
malformed frames, parser/probe/seek composition or undefined Native pixels.

PNG now has separate finite [IHDR error recovery](png-decoder-errors.md).
