# PBM and QOI decoder thread options

PBM and QOI inputs accept scoped `-threads` codec options. The shared codec
option resolver applies Native dictionary replacement before stream matching;
ignored selectors do not evaluate their values. The integer AVOption accepts
expressions, `auto`, and the standard constants with bounds 0..INT_MAX, checking
bounds before ties-to-even rounding. Invalid syntax returns exit code 234 and
out-of-range values 222. Stream copy retains the bytes and reports a warning
instead of failing on an invalid decoder count, matching the reviewed Native
commands. Output options have their own validation behavior, described in
`image-encoder-threads.md`.

The runtime still executes decoding serially. PBM has no frame-worker state.
QOI retains its linear transfer field in logical decoder slots: colorspace=1
sets the slot's field, while colorspace=0 leaves it unchanged. A probe-derived
linear seed initializes all slots, and input seek resets their private state
while retaining that seed. The bitset consumes one bit per requested slot and
is included in resident-memory preflight before opening the input. Counts too
large for the configured budget fail without allocating host threads.

`createMediaBackend({qoi:{defaultDecoderThreads:...}})` supplies the automatic
worker profile; its default is 16 and the configuration is snapshotted. The Node
launcher derives this profile from the logical CPU count using Native's capped
cores-plus-one rule. An explicit input count overrides it.

Live Native comparisons cover PBM/QOI expressions, rounding, bounds, replaced
and unmatched selectors, stream copy, output seeking, and 35-frame QOI transfer
changes with input seeks and worker counts 1/2/3/16. Node and actual workerd/R2
must produce identical complete bytes and exact exit codes, with no failed R2
publication or staging residue. QOI seek tests use Native regular files so the
reference has the same seekable-source capability as the virtual filesystem.
PNG also uses the shared integer evaluation; its worker-state accounting and
additional Native comparisons are described in `png-decoder-threads.md`. This
does not claim all codec thread AVOptions are implemented.
