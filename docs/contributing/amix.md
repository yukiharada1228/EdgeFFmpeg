# amix audio filter

`amix` mixes N audio inputs with per-input weights, optional normalization and a linear dropout transition when an input ends. It runs only in complex audio graphs (`-filter_complex`/`-lavfi` and `compileAudioFilterComplex`); the runtime, negotiation, CLI scope, refusals and evidence are described in [complex audio filter graphs](audio-filter-graph.md). Provenance: `packages/avfilter/NOTICE-AMIX` and `packages/avfilter/NOTICE-AUDIO-GRAPH`; source `packages/avfilter/src/audio-graph/amix.ts`.

## Scope

Options `inputs`, `duration` (longest/shortest/first), `dropout_transition`, `weights`, `normalize`; float/double mixing with the reference's single-rounding multiply-add and float32 `calculate_scales`. Refused: `process_command` weight changes, option expressions, SI/dB/B weight postfixes, inputs whose rate or layout differ. After the first input ends under `duration=longest`, Native's frame sizes (and ramp samples) depend on thread arrival order; see the known difference.

## Evidence

`tests/unit/audio-multi-input.test.ts` and `tests/differential/audio-multi-input.test.ts` (byte comparisons with the pinned macOS arm64 reference at test time).
