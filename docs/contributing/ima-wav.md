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

This is a codec API foundation. WAV/RSO demux integration, public CLI compressed
input/output, encoding, general damaged-stream recovery and production or
cross-platform certification remain unfinished. Container nominal sample counts,
packet clocks, seeking and publication need their own integration evidence.
