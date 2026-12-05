# BMP output clocks

BMP command output now accepts matching `-r`, `-fpsmax`, `-fps_mode` and
`-enc_time_base` options through the shared ordered output-option resolver.
Decoded output uses the shared clock planner and bounded synchronization runs
for duplication, dropping and final flushing. Copy keeps its packet timestamps
and rescales them and their durations into the requested mux timebase.
Framecrc duration inference remains separate from encoder synchronization.

The retained synchronization payload is included in resident preflight. Invalid
applicable clock combinations and values fail before media I/O. Copy follows
Native by ignoring synchronization-mode and encoder-timebase values, while
validating and applying output rate requests. Existing filter planning,
input/output time selection, frame limits, source fencing and transactional R2
publication compose with the output clock.

Framecrc header initialization is deferred until the encoder has a selected
frame. A seek beyond all frames retains the input timebase; zero output frames
can still initialize the encoder after input/output trimming. Header-only output
therefore follows Native initialization rather than a guessed output timebase.

Pinned Native comparisons cover integer and fractional rates, maximum rates,
constant/variable/passthrough modes, explicit/filter encoder timebases, stream
selectors and replacements, invalid options, copy/raw/BMP outputs and complete
binary/framecrc data. They include signed and beyond-EOF seeks, zero/limited
frames, input seek, filters and output durations. Actual workerd/R2 and Node
launcher comparisons supplement Node API checks, including failed-publication
controls and pre-I/O clock memory limits.

Input decoder `-r` now has separate evidence in [BMP input rates](bmp-input-rate.md).
General error policies and complex graphs remain separate work. This does not certify every BMP or output-clock behavior.
