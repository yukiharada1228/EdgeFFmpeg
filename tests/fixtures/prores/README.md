# ProRes fixtures

MOV files encoded from lavfi sources by the pinned reference (`.build/reference/ffmpeg`, FFmpeg 9.0.2) with its
`prores_ks` encoder (two with `prores_aw`), written by its mov muxer with `-bitexact`; the two retagged files are stream
copies with `-tag:v`. `generate.mjs` holds every command (noise and cellauto sources are seeded, so a rerun reproduces
the files) and writes `manifest.json` (description, size and SHA-256 of each file). The files are committed so the tests
never need the encoder: the differential test decodes every file with the pinned reference at test time and compares
byte for byte. Synthesized streams come from `tests/helpers/prores-synth.ts` at test time.
