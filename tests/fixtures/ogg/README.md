# Ogg fixtures

Small files written by the pinned Native reference (`.build/reference/ffmpeg`, FFmpeg 9.0.2 darwin-arm64), with the
`-c copy -f framemd5` listing Native prints for each (`<file>.framemd5`). `tests/unit/ogg.test.ts` checks Edge against
these recordings; `tests/differential/ogg.test.ts` regenerates comparable inputs at test time.

| File | Command |
|---|---|
| `flac-short.ogg` | `ffmpeg -f lavfi -i sine=frequency=300:sample_rate=44100:duration=0.01 -c:a flac -fflags +bitexact flac-short.ogg` |
| `vorbis-short.oga` | `ffmpeg -f lavfi -i sine=frequency=440:sample_rate=44100:duration=0.05 -ac 2 -c:a vorbis -strict -2 -fflags +bitexact vorbis-short.oga` |
| `opus-short.opus` | `ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000:duration=0.03 -c:a opus -strict -2 -fflags +bitexact opus-short.opus` |

The framemd5 files: `ffmpeg -i <file> -c copy -f framemd5 <file>.framemd5`.
