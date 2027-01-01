# Vorbis decoder

Vorbis audio in Ogg, Matroska and WebM files is decoded in TypeScript on the pinned
FFmpeg 9.0.2 model of the native `vorbis` decoder (`vorbisdec.c`), which produces
`fltp`. Native is not executed at runtime and there is no fallback. The vorbis
encoder is not ported.

## Decoder (`@edge-ffmpeg/avcodec`, `src/vorbis/`)

`VorbisDecoder` is opened from the stream extradata like `vorbis_decode_init`.
`decode(packet)` returns one frame (planar float samples in the output channel order
and the first-frame skip), `null` for a comment packet, or throws `VorbisError`. A
packet of type 5 (setup) is skipped by `vorbis_decode_frame` only before a setup header
was parsed (`channel_residues && !modes`). The setup is always parsed when the decoder
is opened, so such a packet reaches `vorbis_parse_audio_packet` and fails with "Not a
Vorbis I audio packet." like Native, counting as a decode error. `invalid-data` means the reference returns `AVERROR_INVALIDDATA` with
the log line as message. `unsupported` means the port refuses.

- **Headers.** `avpriv_split_xiph_headers` accepts both extradata forms (xiph lacing
  after a `2` byte, and three 16-bit lengths). The identification header checks the
  reference's rules: channels above zero, a nonzero rate, blocksizes 64 to 8192 with
  `bl0 <= bl1`, and the framing bit. Header bits read past a header's end read the
  following extradata bytes, as the reference does.
- **Setup.** This is a literal port of the codebook, time domain transform, floor,
  residue, mapping and mode parsers, including their validation messages.
  - Codebooks: dense, sparse and ordered length lists. The work arrays are kept
    across codebooks, so stale lengths survive an early stop of an ordered list.
  - `ff_vorbis_len2vlc` includes the single-entry case. Lookup type 1 builds its
    codevectors with the `fmadd` of `vorbisdec.o`:
    `fma(multiplicand, delta, minimum) + last`. Lookup type 2 is rejected, like
    Native.
  - Floor 1 uses `ff_vorbis_ready_floor1_list`.
  - Residues keep their 16-bit type; an invalid type fails when it is decoded.
  - Mappings cover submaps, the mux and coupling steps.
  - Floor type 0 is parsed and validated, then refused (see below).
- **Bits and VLC.** `bits.ts` models the checked little-endian `get_bits.h` reader,
  whose index stops at `size_in_bits + 8`. It also emulates `ff_vlc_init_sparse` with
  `VLC_INIT_LE`:
  - the sorted long codes, then the short codes;
  - recursive subtables, and `int16` symbols (so symbols of 32768 and above read as
    negative);
  - 8-bit roots, or 11-bit roots above 24-bit codewords.

  `get_vlc2` consumes bits the way the reference does, including invalid codes in a
  single-entry book, which consume nothing.
- **Floor 1.** `vorbis_floor1_decode` runs with its unsigned room arithmetic and its
  `av_clip_uint16` quirks. Then `ff_vorbis_floor1_render_list` runs with
  `render_line_unrolled` (the same pointer arithmetic) and the inverse-dB table.
- **Residue.** `setup_classifs` uses `ff_inverse`, and the partition step uses
  `FASTDIV`. Residue types 0, 1 and 2 use the same element placement as the reference
  (the two-channel fast paths included). Two reference behaviours are kept:
  - The libvorbis length quirk: one partition fewer, then an extra classword per
    channel after pass 0.
  - The overread early return: an overread ends the residue but keeps the packet.
- **DSP.** Each kernel follows the darwin-arm64 reference:
  - Inverse coupling is `ff_vorbis_inverse_coupling_neon`, modelled bitwise. It
    flips the angle's sign with the magnitude's sign bit. With a zero magnitude it
    differs from `vorbis_inverse_coupling_c`.
  - The floor multiply is `ff_vector_fmul_neon`.
  - The inverse MDCT is av_tx `AV_TX_FLOAT_MDCT` with scale `-1`. For that scale,
    `ff_tx_mdct_gen_exp` adds `len/2` to theta. It runs over
    `ff_tx_fft_sr_ns_float_neon` (64 points and up), or over the
    `ff_tx_fft32_ns_float_neon` and `ff_tx_fft16_ns_float_neon` codelets for
    blocksizes 128 and 64. These were added to the shared NEON model in
    `packages/swresample/src/tx-float.ts`.
  - Overlap-add uses `ff_vector_fmul_window_neon` for the equal, long-after-short
    and short-after-long cases.
- **Output.** The output planes follow `ff_vorbis_channel_layout_offsets`, in the
  `ff_vorbis_ch_layouts` layouts: mono, stereo, 3.0, quad, 5.0(back), 5.1(back), 6.1
  and 7.1. The first decoded frame sets `skip_samples` to its length.
  `previous_window` comes from the first long packet's second flag bit, like the
  reference.

The tables (`vwin64` to `vwin8192`, the inverse-dB table, `ff_inverse`) are
generated from the pinned sources by
`tools/differential-runner/vorbis/generate-tables.mjs`.

## Routes (`@edge-ffmpeg/avformat`)

`vorbis-decode.ts` accepts one Ogg (`-f ogg` or probed), Matroska or WebM input with
one selected Vorbis stream. Outputs: WAV, AIFF (up to two channels), AU, raw PCM,
framecrc and framemd5. Options: `-c:a`, `-frames:a`, `-map`, `-map_metadata` and
`-bitexact`. `vorbis-frames.ts` applies the reference's timing and discard rules (its
`decodePacketAudioFrames` also carries the [Opus decoder](opus.md), which adds the
`AV_CODEC_CAP_DELAY` drain; the vorbis decoder does not drain):

- **Ogg.** The packets and their timestamps, end trimming and skip side data come
  from the existing `oggdec.c`/`oggparsevorbis.c` port. They are shifted by the CLI's
  `ts_offset`, which is minus the input start time.
- **Matroska/WebM.** `A_VORBIS` CodecPrivate is the extradata. CodecDelay is
  subtracted from every block timecode (in the track time base). It also becomes
  `initial_padding` and the `skip_samples` side data of the first packet; the stream
  start time is the first pts plus that skip. `ts_offset` is minus the format start
  time, the smallest start time over every track (`update_stream_timings`), not only
  the selected one. Other Vorbis tracks enter that minimum with the same rule. A track
  of any other codec next to the decoded one is refused, because its start time depends
  on parser and decoder timing this route does not model. DiscardPadding (now kept per frame by
  the Matroska demuxer) becomes `discard_padding`, or `skip_samples` when negative.
- **decode.c.** The decoder's first-frame skip is overridden by nonzero skip side
  data. Then the partial skip moves the frame pts, and `discard_padding` trims the
  frame's end.
- **Decode errors.** A rejected packet is dropped and decoding continues, like
  Native's "Error submitting packet to decoder". A decode error rate above
  `-max_error_rate` (2/3) makes Native write the output and exit 69. That case is
  refused.
- **Timestamps.** Frame timestamps follow `ffmpeg_dec.c` `audio_ts_process`: the
  `1/sample_rate` clock, and `av_rescale_delta`, which keeps millisecond-rounded
  Matroska stamps on the sample clock. Gaps pass through to framecrc/framemd5. The
  decoded-audio transform gained a `preserveTimestamps` mode for this: without time
  selection, filters or conversion, it hands frames straight to the encoder. Gaps
  occur in practice. On Ogg streams whose second packet starts at pts 0, oggdec's
  `!os->lastpts` test resets the Vorbis parser in the middle of the page.

  WAV outputs whose codec has a fact chunk (`pcm_f32le`, `pcm_f64le`, A-law, µ-law)
  would count `maxpts - minpts + last_duration`. They are refused when the decoded
  timestamps have gaps. PCM-tag WAV, raw, AIFF and AU output is independent of the
  timestamps.
- **ffprobe.** `-show_streams`/`-show_format` report single-track Matroska/WebM
  Vorbis streams with the decoder's layout, `initial_padding` and start time. Ogg
  Vorbis was already covered.

## Errors and refusals

These fail like Native, with status 183 and no output:

- a corrupt setup header (for example a bad codebook sync);
- a lookup type 2 codebook;
- a missing setup header (the Ogg demuxer's header processing fails).

These are refused before any output:

- floor type 0. Its LSP synthesis calls the host libm's `atan`, `cos`, `exp` and
  `sqrt`, which have no bit-exact counterpart here.
- streams above eight channels;
- in-band identification headers;
- Matroska audio tracks of another codec next to the decoded Vorbis track;
- decode error rates above `-max_error_rate`;
- fact-chunk WAV over timestamp gaps;
- AIFF above two channels;
- time selection, filters, `-ac`/`-ar`, `-cpuflags`, `-xerror` and
  `-max_error_rate`.

Ogg packets without a timestamp and duration are still refused by the Ogg timing port.
This covers rejected packets inside a page and single-page streams whose trimmed last
packet has zero duration.

## Fixtures and tests

The pinned reference encodes stereo only, with one 2048-sample block size. So
`tests/fixtures/vorbis/generate.mjs` combines three sources:

- Native-encoded stereo files (Ogg, Matroska, WebM; 16 to 96 kHz, several qualities).
- Streams from a small test writer, `encoder.mjs`. It covers mono, quad, 5.1 with two
  submaps and two coupling steps, 5.1 with one submap and 7.1. It covers blocksizes
  64 to 8192 with short/long transitions, residue types 0, 1 and 2, floor multipliers
  1 to 4, and subclass, single-entry and 26-bit codebooks. It also covers sparse
  lookup-1 books, `sequence_p`, a two-pass cascade, lookup-0 residue books (skipped),
  the libvorbis quirk, truncated packets, a granule offset, end trimming and one
  rejected packet. The writer muxes its own Ogg pages; the reference remuxes them
  into Matroska.
- Refusal fixtures.

The writer is fixture tooling only.

- `tests/unit/vorbis.test.ts` restates the bit reader, the Vorbis codeword assignment
  (the specification's tree walk), the VLC tables, the coupling algebra,
  `ff_vorbis_nth_root`, `FASTDIV` and the window properties independently. It also
  covers the header errors, the timestamp clock, the discard and error-rate rules and
  the Matroska DiscardPadding.
- `tests/differential/vorbis.test.ts` compares against the pinned reference:
  - the tables and 104 kernel cases against the pinned static libraries
    (`tools/differential-runner/vorbis/oracle.c`);
  - f32le decoding of 21 fixtures;
  - 15 output variants per fixture;
  - declared `-f ogg/matroska/webm/matroska,webm`;
  - the Node launcher;
  - ffprobe fields;
  - two-track Matroska files built by Native where the selected track starts later
    than the other one (24 framecrc/framemd5/WAV outputs), and the refusal of a FLAC
    track next to the Vorbis one;
  - blocks rewritten to start with `0x05`: one such block matches Native byte for byte,
    and enough of them exceed `-max_error_rate` (Native exits 69, the port refuses);
  - the refusal and error statuses.
