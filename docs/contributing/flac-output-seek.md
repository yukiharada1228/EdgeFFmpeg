# FLAC output seek and recording time

Decoded FLAC output now accepts negative `-ss`. It keeps the source samples and
moves encoder PTS forward by the seek magnitude, rounded in the selected audio
sample clock. Output `-t` intersects that shifted recording interval; `-to`
first becomes a duration relative to `-ss`, with `-t` retaining precedence.
Input duration still precedes user filters and resampling.

For example, at 8 kHz `-ss -0.008 -t 0.01` starts at PTS 64 and emits the first
16 samples. Replacing `-t` with `-to` emits 80 samples. Framecrc keeps those
shifted timestamps. Raw PCM, WAV, AIFF and AU carry the selected sample sequence;
their mux adapters subtract the first packet origin while preserving timestamp
deltas and continuity validation.

Positive recording times that round to zero samples use the first actual
surviving frame when its shifted PTS is zero. The trim range records
`maxFrames: 1`; its byte extent is resolved by the iterator. A scalar sample
count cannot predict that boundary or a shifted recording-time frame gate, so `countTrimmedFlacSamples` rejects such a
range. Exact `-t 0` remains empty. A budget that would split the first decoded or
resampled frame is rejected before opening output. FIR resampling can now flush available samples
at an input boundary without marking EOF, reflecting the tail or losing filter
history. This preserves the first resampled frame for tiny recording limits.
Partial flushes use checkpoint schema 2 with an explicit cumulative flush count;
ordinary schema 1 checkpoints remain byte-compatible and readable. The default
general resampler batching remains unchanged.

The integration test calls the current host's exact pinned Native reference and
compares complete files on the public Node backend and actual R2/workerd. It
also invokes the real Node launcher. Its finite matrix covers negative seeks,
rounding boundaries, zero/tiny/ordinary recording limits, `-t`/`-to` precedence,
null/volume/padding/reframing filters, scalar rate conversion and mono remix.
Both declared and zero/unknown STREAMINFO sample counts are exercised. Invalid
stop ranges compare refusal and absence of output; Native's status 234 is not
claimed equal to the backend's generic failure status. R2 cancellation, write
failure and output-budget controls retain the previous published output.

This is finite decoded-output evidence. [Decoded input seeking](flac-input-seek.md) has subsequent scoped evidence.
[Compressed-copy seeking](flac-copy-seek.md) has subsequent scoped evidence.
General timestamp preservation beyond the [decoded flag scope](flac-decode-timestamps.md),
arbitrary filter/rate scheduling, compressed FLAC encoding, metadata/picture/
chapter preservation, all malformed streams, cross-platform and production
conformance remain incomplete. The pre-existing FLAC transformed framecrc and
frame-limit restrictions during rate conversion remain in place.
