# VP8 fixtures

The pinned reference (`.build/reference/ffmpeg`, FFmpeg 9.0.2 darwin-arm64) has no VP8 encoder. The IVF files here are
encoded from lavfi sources by a separate FFmpeg 9.0.2 with libvpx (Homebrew `ffmpeg 9.0.2_1`, libvpx 1.17.0) and
committed; the WebM/Matroska files are remuxed from them by the pinned reference with `-c copy -bitexact`.
`generate.mjs` holds every command and writes `manifest.json` (description, size and SHA-256 of each file). The
differential test decodes and copies every file with the pinned reference at test time and compares byte for byte.
Synthesized streams that libvpx does not produce come from `tests/helpers/vp8-synth.ts` at test time.
