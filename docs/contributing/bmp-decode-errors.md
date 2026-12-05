# BMP decoder error recovery

After a valid initial probe, finite BMP command execution can skip malformed
midstream decoder packets and continue with later valid frames. `-xerror`
stops at the first such decoder error; `-noxerror` restores continuation, with
the last flag taking precedence. `-max_error_rate` uses the shared Native float
option parser and compares the float-rounded failed/attempted decoder ratio.
Excessive error rates return 69; fatal decoder errors return 183. Successfully
processed output is published before these decoder statuses are reported.
Write failures, cancellation and accepted-source changes still abort publication.

Normal rawvideo/image2pipe output uses bounded frame synchronization, including
frame duplication across timestamp holes left by failed packets. Framecrc's
default timing preserves the holes. Explicit output rates use the same existing
synchronizer. Frame-limit stopping retains four successful decoder-frame credits;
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

This is a scoped decoder-packet policy. Initial invalid probes, arbitrary
malformed headers, demux framing/range-read failures, seeking/error scheduling
combinations, other threaded decoder schedules and full stderr parity remain
unfinished. Unsupported valid header families and bitfield layouts retain
explicit implementation refusals; resource-budget failures are not skipped.
