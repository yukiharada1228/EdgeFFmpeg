# TIFF fixtures

The sources are 31x19 pictures computed by `generate.mjs` and written by the pinned reference encoder
(`.build/reference/ffmpeg -c:v tiff -compression_algo raw -bitexact`, kept as `*-native.tif`). libtiff 4.7.2's `tiffcp`
(Homebrew `libtiff`) rewrites them with other byte orders, compressions, predictors, strip sizes, planar configurations,
tiles and fill orders; outputs `tiffinfo` rejects are dropped. Another libtiff can write other bytes, so the files are
committed and `manifest.json` pins the description, size and SHA-256 of each. The differential test decodes every file
with the pinned reference at test time and compares byte for byte; layouts `tiffcp` does not write come from
`tests/helpers/tiff-synth.ts` at test time.
