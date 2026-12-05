# PNG ICC investigation

Native observations are recorded by
`node tools/differential-runner/png-icc/characterize.mjs` in
`.build/png-icc-characterize.json`. The current investigation contains 181
cases and 362 FFmpeg/ffprobe commands: profile sizes and compression levels,
keyword bytes/limits, partial and corrupt streams, chunk priority/duplicates,
late chunks, fifteen PNG wire formats and 35-frame worker sequences. It binds
source snapshots and reverifies the independently reviewed filter oracle.
It is Native characterization, not an EdgeFFmpeg compatibility receipt.

Observed behavior and pinned pngdec.c/pngenc.c explain several requirements:

- Native retains arbitrary profile bytes; it does not require a valid ICC
  document for this opaque side-data path. Empty profiles remain side data,
  although the encoder emits no iCCP chunk for zero-length data.
- A keyword may contain up to 79 bytes before its zero terminator. Encoding
  truncates to 79 bytes and substitutes `icc` for an empty name. Raw bytes need
  preservation independently of their UTF-8 interpretation.
- Invalid compression methods/checksums fail decoding. Empty and some truncated
  zlib inputs yield an empty or partial profile; trailing bytes and additional
  members are ignored. Native's output-buffer growth affects partial streams.
  The ICC path therefore cannot simply reuse exact-extent IDAT inflation.
- cICP takes priority over ICC attachment. Otherwise ICC blocks sRGB/cHRM/gamma
  updates at first IDAT, but previous codec fields remain. An empty profile also
  participates. Late ICC chunks are validated without attaching to that frame;
  a later gAMA dictionary tag may still be present.
- Stream probing uses AVDISCARD_ALL and skips iCCP while reading sRGB/cHRM/gAMA.
  The actual decoder can inherit those probe colors even when ICC blocks later
  updates. Explicit input primaries/transfer values override that inherited
  seed. API comparisons must control the initial codec state rather than confuse
  stream probing with one fresh decode.
- The encoder writes ICC before the other color chunks, suppresses cICP when
  ICC side data exists and still writes sRGB when frame primaries/transfer match
  sRGB. ICC compression uses the encoder level and its own call pattern.

A separate pinned [metadata reactor](../../tools/codecs/zlib-metadata/README.md)
provides bounded zlib primitives without changing the existing PNG row module.
Decoder/encoder integration, owned profile representation, transient and retained
memory accounting, partial-stream growth policy, stored-level compression and
color-dependent side-data propagation still require implementation and Native
Node/R2 comparisons. The two old ICC exclusions remain explicit until then.
