# MP3 fixtures

`generate.mjs` regenerates every file here from synthetic `lavfi` signals
(sine, seeded pink noise and click expressions) rendered by the pinned
reference ffmpeg and encoded by a local LAME (`manifest.json` records the
version; LAME 4.0 was used). No third-party recordings are involved, so the
audio carries no license of its own. The Layer II file comes from the pinned
reference `mp2` encoder.

Byte-level edits derive further cases from the LAME output:

- `*-intensity-*`: mode_ext bit 0 set on every joint-stereo frame (intensity
  stereo; the LAME tag CRC no longer matches, so no encoder tag is exported).
- `*-mixed-*`: switch_point set on every short-block granule (mixed blocks,
  including the 8 kHz case).
- `s44-vbri-cbr128`: a silent first frame carrying a Fraunhofer VBRI header.
- `s44-apetag-cbr128`: an APEv2 tag after the audio.
- `s44-truncated-cbr128`: the final frame cut short.

`manifest.json` also records, for each decodable file, SHA-256 digests of the
pinned reference's untrimmed mp3float output (default NEON synthesis window and
`-cpuflags 0`), untrimmed `mp3` output and the default trimmed WAV. The unit
suite checks those digests without running the reference; the differential
suite compares against the live reference. Regenerate with
`node tests/fixtures/mp3/generate.mjs [lame]` from the repository root; the
output is reproducible for the recorded LAME and reference.
