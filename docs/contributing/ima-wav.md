# IMA WAV ADPCM decoder API

`decodeImaWavBlock` decodes one bounded block of `adpcm_ima_wav` into owned
little-endian `s16p` planes. It supports mono/stereo and the pinned decoder's
2-, 3-, 4- and 5-bit codes, including channel striping and predictor/index
saturation. No Wasm module or Native runtime is used by the implementation.

The format supplies channels, sample rate, bits per code and optional block
alignment. A positive alignment clamps decoding to that block; zero/omitted
uses the supplied packet. The result contains the frame and `bytesConsumed`.
Four-bit decoding consumes complete groups after the channel headers. Other
bit depths follow Native's remainder-skip rule. Callers can inspect remaining
packet bytes explicitly; a partial group is not silently reported as decoded
samples. Each block initializes its own predictors and indices from its headers.

Decoded duration comes from complete coded groups, not packet duration hints.
The frame preserves the packet timestamp and its time base by value. Output
does not alias input and remains valid across further calls. `maxFrameBytes`
bounds the aggregate output allocation before it occurs, and an aborted signal
preserves its reason. Invalid step indices and incomplete channel headers fail
explicitly.

The development oracle calls the actual pinned `ADPCM_IMA_WAV` decoder callback,
through an initialized codec context. It does not reproduce the quantizer in the
oracle. Its build verifies the primary binary, six static libraries, source
commit and internal headers, then records the executable/source/library hashes.
The finite report has 2,329 passing assertions: 2,248 exact PCM comparisons,
64 malformed-header refusals and 17 owned API controls. Native packet fixtures
use an 8 kHz clock, initial step-index boundaries, six payload patterns, complete
group counts 0/1/3/17 and additional partial/alignment cases.
Node and actual workerd compare PCM bytes, sample counts, planar sample format,
consumed bytes and malformed-header refusals over finite boundary/pattern/group
and alignment cases. Eight independently wrapped RIFF/WAV files also compare the
public decoder with fresh pinned Native CLI PCM output.

The codec API and the bounded WAV/CLI connection below are partial coverage.
Encoding is described separately in [adpcm_ima_wav encoder](adpcm-ima-wav-encoder.md).
The same WAV source and command adapter also decode Microsoft ADPCM (tag 2), and both accept `-f framemd5` output;
see [adpcm_ms](adpcm-ms.md).
General damaged-stream recovery and production or cross-platform
certification remain unfinished.

## Bounded WAV input and CLI

Finite RIFF/WAVE tag 17 input now dispatches by its format header, with or
without `-f wav`, and reuses the accepted source handle. `openWav` exposes coded
bit depth, block geometry, average byte rate, original fact count, nominal
duration and independently calculated decoded sample capacity. Compressed
packets use Native's ten-packets-per-second power-of-two byte grouping, aligned
to whole blocks. Its public sample seek starts at the containing block.

The command adapter instead follows Native WAV input seeking: physical blocks
are selected using the declared average byte rate, then accurate sample trimming
uses the reached block's clock. Nominal fact counts are advisory: Native-encoded
1000-sample stereo input can produce 1017 decoded samples including padding.
Count and encode passes both follow actual frames rather than truncate at fact.

```mermaid
flowchart LR
  Command[CLI composition] --> WAV[containers: RIFF metadata and ranges]
  Command --> Bridge[avformat: borrowed frame source]
  WAV --> Bridge
  Bridge --> Codec[avcodec: owned IMA block decode]
  Bridge --> Core[Core resource reservations and cancellation]
  Bridge --> Transform[shared decoded audio count and encode passes]
  Transform --> Publish[transactional output and source generation fence]
```

The source contract is an async iterator with prepare/close, bounded frame
metadata and borrowed `s16p` planes. The bridge accounts one encoded allocation
and one decoded block, releases both on failure/cancellation, and detaches stalled
provider reads while observing late rejection. Downstream sample width controls
chunk size. No container-to-codec dependency, DI container or new repository
layer is needed; the command composition supplies the concrete frame factory.
The existing FLAC adapter supplies the same contract to preserve its transform
and publication behavior.

Supported output families are raw PCM, WAV, AIFF, AU and framecrc, with the
existing muxers' codec restrictions. Scoped output/input seek, duration/stop,
frame limits and timestamp flags are connected. The finite filter/rate/channel connection is described in
[audio transform ordering](audio-remix-rate-order.md). Compressed copy/encoding,
multistream input, arbitrary ancillary metadata
preservation, RF64/BW64/RIFX and general damaged-stream recovery remain refused
or unfinished. Files with ancillary chunks require `-map_metadata -1`; this
conservatively includes Native encoder LIST tags. A trailing incomplete four-bit
group is refused during the prepublication counting pass. RSO tag 0x0101 keeps
its existing refusal, matching the pinned Native RSO demuxer's PATCHWELCOME path.

The integration suite compares 614 complete commands on each of Node and actual
workerd/R2: 2–5 bits, mono/stereo, finite nominal counts, signed input seeks,
accurate output trims, copyts/start-at-zero, frame limits, five muxer families,
five additional PCM widths and actual Native-encoded padded/longer WAV input.
Eight real Node launcher commands compare whole WAV files. Framecrc is semantic
evidence; actual PCM/container bytes provide audio bit-exact evidence. Eight
additional cases compare public WAV nominal duration and compressed packet
PTS/duration/size with pinned ffprobe. Four R2 failures verify prior-output
preservation and staging/multipart cleanup. Owned bridge/dispatch/probe controls
cover budgets, source metadata changes, cancellation, malformed input and
explicit refusals. This finite current Darwin-host scope does not certify Linux,
production limits or complete FFmpeg behavior.

The final new-feature acceptance has 1,279 passing cases, with zero failures or
skips: 836 exact audio-file byte comparisons, 400 semantic framecrc comparisons,
eight demux metadata/packet comparisons, four R2 rollback controls and 31 owned
bridge/dispatch/probe controls. A combined current-source regression run passes
7,293 cases, including the existing 5,992 terminal-FLAC cases and decoded FLAC
backend/launcher tests. The canonical check passes 363 unit files, 3,818 tests
and the existing 11 skips, plus all four type configurations, declaration output,
lint and package boundaries. That integration milestone brought the compact compatibility catalog to 180,455
exact contracts. The later filter/rate scope and current counts are described in
[audio transform ordering](audio-remix-rate-order.md).
