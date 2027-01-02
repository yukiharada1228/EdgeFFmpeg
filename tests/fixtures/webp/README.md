# WebP fixtures

The pinned reference (`.build/reference/ffmpeg`, FFmpeg 9.0.2 darwin-arm64) has no WebP encoder. The files here are
encoded by libwebp 1.6.0 (Homebrew `webp`: `cwebp`, `img2webp`) from PAM sources that `generate.mjs` computes, and
committed; the chunk-level variants (forced ALPH filter methods, metadata and unknown chunks, canvas mismatches, pipes,
an image2 sequence, EXIF, truncated and invalid files) are assembled by the same script. `manifest.json` pins the
description, size and SHA-256 of each file. The differential test decodes every file with the pinned reference at test
time and compares byte for byte; streams libwebp does not write come from `tests/helpers/webp-synth.ts` at test time.
