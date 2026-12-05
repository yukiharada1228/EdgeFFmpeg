# FLAC packet-copy seeking and time selection

Random-access FLAC input now supports signed input/output `-ss`, `-t` and `-to`
when copying packets to native FLAC or framecrc. No decoder, Wasm module or
re-encoding is used. Input lookup reuses the pinned Native byte-position search;
a failed seek leaves packet input at EOF instead of restarting at zero.

Copy retains whole compressed packets. For an 8 kHz source with a first packet
at sample zero, input `-ss 0.008` shifts its DTS to -64 while retaining its entire
payload. Omitting output `-ss` permits that preroll under Native's default copy
policy. Explicit output `-ss 0` drops the negative packet; output `-ss 0.000001`
also checks the packet's estimated microsecond DTS even though the final output
offset rounds to zero samples. No decoded sample slicing is substituted.

Packets at or past independent input/output recording deadlines are rejected
before acquiring their payload chunks. Output start selection applies until the first accepted
packet. Earlier packets are drained with bounded reads and released leases so
the demuxer can advance. The output clock then subtracts the rounded output
start. Zero input duration can still retain a negative-DTS preroll packet after
input seeking, rather than unconditionally producing an empty packet sequence.

The ordinary demux API accepts `inputSeekUs` and seeds timestamp fill-in with the
selected Native DTS. Metadata still comes from the original accepted source;
packet ranges start at the selected physical byte position. FLAC muxing retains
original STREAMINFO totals/MD5 even for partial output, matching the existing
Native copy behavior. Framecrc exposes the selected packet timestamps, durations,
payload sizes and checksums. Existing metadata and duplicate-map restrictions
remain explicit; the new timing adapter does not silently discard them.

Both output routes revalidate the accepted original generation after mux
preparation and before publication. R2 cancellation, write failure, output-budget
and late source replacement controls preserve the previously committed output
and leave no staging or multipart residue. The Worker copy fixture contains no
Wasm module and the real launcher omits codec-module options.

Tests compare complete Native files on Node and actual R2/workerd for 17, 257 and
4097-sample 8 kHz stereo 16-bit sources, zero/large input padding, known/unknown
sample totals, absent/signed/fractional/zero/end/past-end input seeks, output
starts and durations, frame limits, input recording limits and duplicate framecrc
maps. Invalid stop ranges assert refusal/no output; Native status 234 is not
claimed equal to a generic backend failure. Owned controls separately verify
whole-packet timing, skipped-payload release on cancellation, policy snapshots
and post-seek DTS fallback. The legacy duration-only helper remains separate
because its scalar result cannot represent a seeked clock.

The accepted feature report contains 2,305 passing assertions: 1,116 complete
FLAC byte comparisons, 1,156 complete framecrc text comparisons, 12 invalid-range
refusals, eight R2 failure controls and 13 owned controls. Only complete FLAC byte
comparisons register the audio bit-exact mode; framecrc checksums register semantic
coverage. Another 159 existing integration/demux/duration assertions passed.

Scoped [copyts/start_at_zero](flac-copy-timestamps.md) now has separate evidence.
This finite current-host scope does not establish decoded timestamp flags,
copy_prior_start overrides, nonseekable transport, fastseek/cached indexes,
arbitrary damaged-stream/metadata recovery, complete compressed scheduling,
FLAC encoding or cross-platform/production conformance.
