# Matroska fixtures

`generate.mjs` writes every `.mkv` here with the pinned reference ffmpeg's matroska muxer: synthetic `lavfi` sine
signals and `testsrc` patterns, and H.264 stream copies of the frozen MP4 corpus
(`compat/behavior-specs/h264/mp4.json`). No third-party media is involved.

| File | Content |
|---|---|
| `pcm-s16-stereo-8k`, `pcm-s24-mono-22k`, `pcm-f32-3ch-16k` | A_PCM/INT/LIT and A_PCM/FLOAT/IEEE, 4096-sample blocks |
| `pcm-offset-8k` | `-itsoffset 1.5`: clusters start at 1500 ms |
| `pcm-tagged-8k` | Info Title, a global ARTIST tag and a track language |
| `pcm-lavf-8k` | written without `-bitexact` (random SegmentUID/TrackUID, `Lavf63.1.102` apps and tags) |
| `flac-mono-44k`, `flac-51-48k` | A_FLAC; the 5.1 file carries a WAVEFORMATEXTENSIBLE_CHANNEL_MASK comment |
| `rawvideo-nv12-ntsc`, `rawvideo-gray` | V_UNCOMPRESSED NV12 at 30000/1001 and Y800 with a Colour element |
| `h264-reorder2`, `h264-reorder1-pcm`, `h264-noreorder-offset`, `h264-flac-pcm` | V_MPEG4/ISO/AVC with reorder depths 2, 1 and 0, with PCM/FLAC tracks and a 500 ms offset |

`manifest.json` records each file's size and SHA-256 plus the SHA-256 of the reference's `-map 0 -c copy` framecrc and
framemd5 listings, its `-cpuflags 0 -vn -bitexact` WAV decode and its rawvideo decode (H.264 with
`-fps_mode passthrough`). `tests/unit/matroska-demux.test.ts` checks those digests without running the reference;
`tests/differential/matroska-demux.test.ts` compares against the live reference. Regenerate with
`node tests/fixtures/matroska/generate.mjs` from the repository root; every file except `pcm-lavf-8k` is reproducible.
