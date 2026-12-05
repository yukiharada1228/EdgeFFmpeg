# BMP parser resynchronization

`openBmpStream` retains strict aligned framing by default. Its opt-in
`parserMode: 'native'` uses the pinned BMP parser state machine, including valid
header recognition, declared-size skipping, negative overread and EOF flush.
A leading non-image prefix can become its own packet. Bytes between frames stay
with the preceding packet, and trailing bytes remain in the final EOF packet.
They are preserved for copying and passed to decoder error handling.

Native image2pipe parsing receives semantic 4096-byte input packets.
`parserPacketMode: 'whole-file'` models the finite post-flush input packet used
by seeking; the default is `'chunks'`. Physical short reads do not change these
semantic boundaries. The implementation keeps pending/overread state as source
ranges, reads through a bounded cache and independently allocates only emitted
packets. Whole-file semantics therefore work even when the file exceeds the
per-packet budget. Packet/frame/read limits, cancellation and captured options
remain enforced. Whole-file semantic sizes above signed 32-bit remain refused.

The BMP command path, copy metadata scanner and post-flush seek replay now use
this mode. If the initial packet is invalid, bounded pre-seek metadata analysis
can retain a usable later frame. Invalid information-header errors preserve
Native's unsupported-feature exit 176 when appropriate; ordinary invalid-data
errors use 183. Copy and decoder recovery keep their existing publication policy.

Native comparisons validate full packet boundaries and complete bytes across
four image geometries, leading/inter-frame/trailing junk, declared-size and DIB
mutations, semantic packet boundaries and three physical short-read profiles.
CLI comparisons include raw/BMP/copy outputs, both muxers, xerror, zero frames
and input seeking. Actual workerd/R2 and the real launcher exercise the same
command path; R2 faults cover source replacement, writes, cancellation and
commit failure. Unit checks preserve strict defaults, option snapshots, packet
ownership, cancellation/frame gates, parser budgets and paged whole-file input.

These checks do not establish arbitrary malformed BMP decoding, full range-read
error policy, all seek/index cases, stderr parity or production certification.
Arbitrary malformed bitfield/header ordering and other decoder features remain
incomplete; the supported bitfield cases have separate [evidence](packed-rgb.md).
