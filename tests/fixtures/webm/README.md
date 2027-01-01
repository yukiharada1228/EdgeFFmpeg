# WebM fixtures

The WebM containers here are written by the pinned Native reference (`.build/reference/ffmpeg`, FFmpeg 9.0.2
darwin-arm64) with `-c copy -bitexact`. The pinned build has no VP8/VP9 encoder, so the VP8/VP9 elementary streams
come from IVF files encoded by a separate FFmpeg 9.0.2 with libvpx 1.17.0 (Homebrew). Only the Native remux is
committed. `tests/differential/webm-mux.test.ts` copies every input below with Native and with Edge and compares the
files byte for byte. `tests/unit/webm-mux.test.ts` checks Edge against the recordings in `native/`.

| File | Source | Native command |
|---|---|---|
| `vp8.webm` | `ffmpeg -f lavfi -i testsrc=size=64x48:rate=10:duration=1.5 -pix_fmt yuv420p -c:v libvpx -b:v 64k -g 6 -bitexact vp8.ivf` | `-i vp8.ivf -c copy -bitexact vp8.webm` |
| `vp8-sar.webm` | the same `vp8.ivf` | `-i vp8.ivf -c copy -aspect 16:9 -bitexact vp8-sar.webm` (DisplayWidth/DisplayHeight) |
| `vp9.webm` | `ffmpeg -f lavfi -i testsrc=size=64x48:rate=10:duration=1.5 -pix_fmt yuv420p -colorspace bt709 -color_range tv -c:v libvpx-vp9 -b:v 64k -g 6 -bitexact vp9.ivf` | `-i vp9.ivf -c copy -bitexact vp9.webm` |
| `vp9-rgb.webm` | `ffmpeg -f lavfi -i testsrc=size=64x48:rate=10:duration=1.5 -c:v libvpx-vp9 -b:v 64k -g 6 -bitexact vp9rgb.ivf` (profile 1, GBR) | `-i vp9rgb.ivf -c copy -bitexact vp9-rgb.webm` |
| `vp9-opus.webm` | `ffmpeg -f lavfi -i testsrc2=size=96x64:rate=12:duration=6.5 -pix_fmt yuv420p -c:v libvpx-vp9 -b:v 48k -g 30 -bitexact vp9long.ivf`, and Native `-f lavfi -i sine=frequency=330:sample_rate=48000:duration=6.5 -ac 2 -c:a opus -strict -2 -b:a 24k -bitexact opuslong.opus` | `-i vp9long.ivf -i opuslong.opus -map 0 -map 1 -c copy -bitexact vp9-opus.webm` |
| `opus-trim.webm` | `tests/fixtures/ogg/opus-short.opus` | `-i opus-short.opus -c copy -bitexact opus-trim.webm` (CodecDelay, BlockDuration, DiscardPadding) |

`native/` holds Native outputs: `opus-short.webm` and `vorbis-short.webm` (`-i tests/fixtures/ogg/<file> -c copy
-bitexact`), `styled-copy.webm` (`-i tests/fixtures/subtitles/styled.vtt -c copy -bitexact`), `styled-srt.webm`
(`-i tests/fixtures/subtitles/styled.srt -bitexact`, the webvtt encoder), and `vp9.webm`, `vp8-sar.webm`,
`opus-trim.webm` (`-i <fixture> -c copy -bitexact`).
