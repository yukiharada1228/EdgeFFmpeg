# Decoded audio filter, rematrix and FIR order

IMA WAV input now uses the shared decoded audio transform pipeline for the
finite existing `anull`, constant `volume` (float/fixed/double), `aformat`,
`apad` and `asetnsamples` subset. Mono/stereo output conversion and scalar
sample-rate conversion are connected to raw PCM, WAV, AIFF and AU output;
unchanged-rate framecrc/frame limits retain the existing scheduling guards.
Rate-changing framecrc/positive frame limits and general filter graphs remain
refused. The `atrim`/`asetpts` pair, refused when this document was written, is
now registered (see [atrim](atrim.md) and [asetpts](asetpts.md)); its rows in
`tests/integration/ima-wav-transform.test.ts` now compare Native output bytes. CLI seek/duration
options already provide separately tested trimming. Arithmetic-sensitive
conversion requires `-cpuflags 0`.

The Native graph for stereo IMA input and
`-af volume=0.7 -ac 1 -ar 11025 -c:a pcm_s16le` converts decoded `s16p` to
floating point at the original rate, runs volume, then combines rate and
channel conversion before final signed-16 output. The rate-boundary planner retains
the actual encoder sample format separately from the floating negotiation hint
used by a following channel conversion. Reusing the floating hint for FIR
placement incorrectly moves conversion ahead of volume and accurate input
trimming. Reusing the encoder hint for filter negotiation can instead choose
the wrong integer precision after a floating format constraint.

A local packed filter representation also does not prove that Native inserts a
converter. Fixed volume accepts the source's `s16p` planes; it can keep that
format through the filter. Rate-boundary planning follows the merged Native format sets. Source formats
merge first without input trimming, and after the user filters when an input
time option inserts Native atrim. For fixed volume followed by an explicit
`aformat=sample_fmts=s16` constraint, the automatic converter can therefore move
from between those filters to before the input trim. Both transformation passes
carry the same input-time negotiation decision.

Format negotiation binds the accepted source channel count before decoding. A
redundant `-ac` allows the encoder format to merge; an actual channel change
uses the floating matrix negotiation hint. The request's filter description is
captured before provider I/O, so binding does not reread a command changed by a
callback. A decoder reporting different channel metadata fails before counting
or output opening, with source cleanup.

Within the combined sample-rate/rematrix stage, Native chooses the operation
order using the channel/rate ratios. Stereo-to-mono resamples each channel first;
mono-to-stereo above a 2x ratio also resamples first. The shared pipeline retains
FIR internal precision through the following rematrix and quantizes only at the
encoder. Mixing before FIR can differ by a PCM unit on nonconstant signals.
This rule follows the pinned SWR initialization policy and is validated against
actual Native output, rather than inferred from frame checksums.

The resampling adapter accepts a downstream channel bound. It still accepts a
full legal input frame, but sizes emitted chunks for the larger downstream
layout and sample width. This prevents a subsequent mono-to-stereo rematrix from
exceeding the per-buffer limit without rejecting otherwise valid source frames.
Existing Core FIR/history/payload reservations and borrowed-frame cleanup remain
in force. Owned tests check a full input frame, wider double-precision rematrix
chunks, zero leaked reservations and invalid bounds before source access.

Fresh Native commands compare all four IMA code depths and mono/stereo sources,
constant and nonconstant Native-encoded inputs, input seeks, recording/output
trims, 1/0 frame limits, padding/reframing, scalar integer/float/double filters,
up/down rates and real Node launchers. Both Node and actual workerd/R2 compare
complete files; framecrc and explicit unsupported-filter controls are recorded
as semantic evidence. Four R2 injected failures preserve previous output and
clean staging/multipart state. Separate fresh FLAC mono/stereo inputs and two
lengths compare the same shared ordering on Node/R2, including nonconstant
waveforms and input seek.

This finite current-host scope does not certify arbitrary filter combinations,
all rate ratios, malformed-stream recovery, checkpointed FIR/rematrix state,
Linux output identity or production resource limits. Native remains a
development-only oracle; production execution uses the existing TypeScript and
configured codec implementations.

The expanded acceptance passes 2,388 cases with zero failures/skips. It adds
2,352 exact contracts: 2,078 full audio-file byte comparisons, 160 semantic
framecrc comparisons, 104 `atrim`/`asetpts` controls (originally refusals, now
Native byte comparisons), four R2
rollback controls and six owned channel-envelope/accepted-metadata controls.
Three existing blanket-refusal contracts retain their IDs and become fresh Native PCM-byte
comparisons; their names/modes/scope migration is recorded explicitly. The
remaining assertions are retained dispatch/resampler regressions. The compact
catalog reaches 182,807 contracts, while capability status stays 258 partial
of 2,499 and zero certified.

The final current-source regression run also passes all 13,750 existing FLAC
clock/terminal-packet, decoder/launcher and IMA connection/WAV comparison cases,
with no failures or skips. The canonical check passes four type configurations,
declaration generation, lint, package boundaries and 3,824 unit tests in 364
files, retaining the existing 11 skips. Catalog/storage/capability checks pass
21 assertions after registration.
