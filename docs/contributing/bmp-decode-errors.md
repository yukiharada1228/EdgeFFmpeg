# BMP decoder error recovery

Finite BMP command execution can skip malformed decoder packets at the start
or in the middle and continue with later valid frames. Initial negotiation uses
the first successfully decoded frame, retaining the packet timeline. Input rate
overrides assign both PTS and DTS from successfully decoded frame counts. `-xerror`
stops at the first such decoder error; `-noxerror` restores continuation, with
the last flag taking precedence. `-max_error_rate` uses the shared Native float
option parser and compares the float-rounded failed/attempted decoder ratio.
Excessive error rates return 69; fatal decoder errors return 183. Successfully
processed output is published before these decoder statuses are reported.
Write failures, cancellation and accepted-source changes still abort publication.

Normal rawvideo/image2pipe output uses bounded frame synchronization, including
frame duplication across timestamp holes left by failed packets. Framecrc's
default timing preserves the holes. Explicit output rates use the same existing
synchronizer. Filter time limits, frame limits and encoder time limits retain three, four
and five successful decoder-frame credits respectively;
failed packets do not consume these credits. This provides a bounded frame-local queue profile without running threads.
Native can stop before a queued error is submitted: repeated identical commands
produced both success and decoder-error exits near the frame-limit boundary.
Zero/one/two frame-limit cases place errors before/after that boundary and sample
eight actual Native traces. The adapter must match status, file existence and
full bytes of an observed trace. This is trace admissibility, not per-run exit
status determinism. Synchronizer state and payload retention are included in the
existing resident-budget preflight.

The comparisons start with a valid BGR24 frame, then one/three/five malformed
packets, then another valid frame. Mutations cover invalid depth, zero width,
unknown compression and a pixel offset outside the packet. Seven flag/rate
policies compose with plain output, explicit scaling, output rate and zero-frame
limits for BMP/rawvideo/copy output and framecrc/image2pipe. Tests compare exact
status, file existence and full bytes, including empty and partially published
files, on Node, actual workerd/R2 and the real launcher.

Initially malformed packets and streams with no decodable frame have separate
comparisons. All-invalid streams publish an empty file: an excessive decoder
error ratio returns 69; otherwise encoder initialization failure returns 183.
Fatal initial decoder errors also publish empty output with status 183. Empty
publication uses the same accepted-source fence and transactional output group.
R2 checks inject input changes/replacement, commit failures and cancellation
before commit, ensuring these abort publication and leave no output or staging.

This is a scoped decoder-packet policy. Arbitrary malformed initial headers,
demux framing/range-read failures, broader seeking/error scheduling
combinations, other threaded decoder schedules and full stderr parity remain
unfinished. Unknown information-header families follow Native unsupported-feature or
invalid-data status ordering. Unsupported bitfield layouts retain explicit
implementation refusals; resource-budget failures are not skipped.
