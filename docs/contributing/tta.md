# TTA (True Audio) codec and container

TTA input and output are a dedicated backend, in the same way as FLAC. It covers
`codec.tta`, `decoder.tta`, `encoder.tta`, `demuxer.tta` and `muxer.tta`. The
sources are ported from the pinned FFmpeg 9.0.2 tree (`946fcce0`):

- `libavcodec/tta.c`, `ttaenc.c`, `ttadata.c` and the scalar `ttadsp.c`/`ttaencdsp.c`;
- `libavformat/tta.c` and `ttaenc.c`, plus the parts of `apetag.c`, `id3v1.c` and `seek.c` they use.

No Wasm and no Native runtime are involved. Licences are in `NOTICE-TTA` in
`packages/avcodec`, `packages/containers` and `packages/avformat`.

| Layer | Files | Role |
|---|---|---|
| avcodec | `src/tta/data.ts`, `decode.ts`, `encode.ts` | Shift tables, Rice state, the decoder and encoder hybrid filters, `PRED`, CRC32, `parseTtaExtradata`/`decodeTtaFrame`, `ttaEncoderParameters`/`encodeTtaFrame`. |
| containers | `src/tta/demux.ts`, `mux.ts` | `openTta` (header, seek table, CRC checks, APEv2 footer items, ID3v1 flag), `ttaSeekFrame`, `probeTta`; `muxTta`/`planTtaMux` (header, seek table, queued packets, APEv2 tag). |
| avformat | `src/tta-dispatch.ts`, `tta-decode.ts`, `tta-encode.ts`, `tta-frames.ts` | Routes TTA input (`tta_probe`, `-f tta`, or a `TTA1`/`ID3` head with the `.tta` extension) and TTA output (`-f tta` or `.tta`). |

## Routes

| Command | Path |
|---|---|
| `.tta` to WAV, AIFF, AU, raw PCM (`-f s16le` and so on) or framecrc | The decoded frames go through the shared decoded-audio transform that IMA WAV and FLAC use. `-ss`/`-t`/`-to`, `-frames`, `-ac`/`-ar`/`-af` and timestamp flags behave as on those routes. |
| WAV or raw PCM to `.tta` | The encoder takes `pcm_u8`, `pcm_s16le/be`, `pcm_s24le/be` and `pcm_s32le/be`, which decode to `u8`, `s16` or `s32` without conversion. It writes 8-, 16- or 24-bit TTA; S32 is always coded as 24 bits, as `tta_encode_init` does. |
| `.tta` to `.tta` without `-c copy` | The stream is decoded and encoded again, as Native does. |
| `.tta -c copy` to `.tta` | The header takes the format field from the extradata, the channel count and the decoder's `bits_per_raw_sample`. When `tta_decode_init` fails (an encrypted stream without a password, format 3), Native still copies the stream with `bits_per_raw_sample` 0, and so does Edge. |

The decoder outputs what `tta_decode_frame` outputs. `u8` is biased by `0x80`,
`s16` is plain, and 24-bit samples become `s32` shifted left by 8. Frame sizes are
`256 * rate / 245`. A short last frame is detected from the header's
`data_length` and the remaining 32 to 39 bits, which is the Native rule.

The layouts come from `tta_channel_layouts`: stereo, 2.1, quad, 5.1, 6.1(back)
and 7.1(wide) for 2, 3, 4, 6, 7 and 8 channels. Mono and five channels stay
`AV_CHANNEL_ORDER_UNSPEC`. Native guesses a layout only for the demuxer's codec
parameters, not for decoded frames, so WAVE_FORMAT_EXTENSIBLE output writes a zero
channel mask and framecrc reports `1 channels` or `5 channels`.

An `-ss` on a TTA input seeks to the index entry, `av_index_search_timestamp`
with `AVSEEK_FLAG_BACKWARD`, at `av_rescale(ss, rate, 1e6)`. Accurate trimming
then applies from that frame's clock.

## Arithmetic

All C integer arithmetic is reproduced exactly:

- In the decoder filter, `qm` is `uint32`. Products and sums wrap modulo 2^32 (`Math.imul`).
- The encoder filter's `int32` operations wrap the same way, matching the object code.
- `PRED(x, k)` is the 64-bit `(((uint64)x << k) - x) >> k` truncated to 32 bits. It equals `floor(x * (2^k - 1) / 2^k)` and is exact in a double.
- The Rice sums are `uint32`. `value += ff_tta_shift_1[k0]` wraps as `int32`.
- The decoder refuses `k > MIN_CACHE_BITS` (25) and `unary > INT32_MAX >> k`, as `get_bits` does.

The encoder also models the little-endian `PutBitContext`:

- The packet allocation is `nb_samples * 2 * channels * bps`. It doubles, and the frame restarts, while an escape code would leave fewer than `unary + 100` bits.
- Bits are stored in `BUF_BITS` words. A word that completes with fewer than `BUF_BITS/8` bytes left is dropped ("put_bits buffer too small").
- `flush_put_bits` stores the remaining bytes bytewise and asserts on overrun.
- The pinned darwin-arm64 build uses `BUF_BITS` 32. The `linux-x64` numeric profile selects 64.

When a tiny last frame's CRC does not fit the allocation, Native emits
uninitialized packet bytes, or on a 64-bit buffer aborts. Edge refuses those
frames explicitly instead of guessing the bytes. Whether a frame is refused
depends on its sample values, not only on its format and length, and it is not
limited to one-sample frames. With the differential test's fixed signal the
refused cases are one-sample frames of u8 with 2, 3 or 6 channels and of s16
mono. With random-noise input Native also logs "put_bits buffer too small" (and
Edge refuses) for u8 mono frames of 2 or 3 samples, u8 stereo frames of 2
samples and one-sample u8 frames with 4 or 5 channels, including a short last
frame of an otherwise ordinary file. Expect refusals on any u8 or s16 file whose
last frame is only a few samples long. When the CRC is dropped exactly at the
end of the allocation, the zeroed `AV_INPUT_BUFFER_PADDING_SIZE` bytes are
reproduced; one-sample u8 mono is the usual example.

The muxer must write the seek table before the data. Native queues every packet
in memory. Edge encodes twice instead: the first pass records packet sizes and
durations, and the second pass writes. Both passes are bounded by the resident
budget. `planTtaMux` refuses two frames whose duration differs from
`frame_size` with Native's "Invalid frame durations".

## Metadata

Without `-bitexact` (or `-fflags +bitexact`) the muxer writes an APEv2 tag with
`encoder=Lavf63.1.102`, the entry `mux.c` adds. With it, no tag is written.

Input tags are handled as follows:

- An APE `encoder` item alone never reaches the output, because the muxer always replaces or deletes that key. Native-written `.tta` files therefore decode and copy as Native does.
- For WAV input, a `LIST INFO` that holds only `ISFT` becomes the same `encoder` key and is accepted.
- Other APE items, APE binary items (cover art, which Native turns into extra streams), an ID3v1 trailer, and WAV chunks other than `fmt `/`fact`/`data` are refused unless `-map_metadata -1` is given, or the output is raw PCM or framecrc, which never carry tags.
- An ID3v2 prefix is always refused.

## Errors

The demuxer keeps the pinned statuses:

- 183 (`AVERROR_INVALIDDATA`): "nonsense samplerate", "invalid number of samples", "Header CRC error", "Seek table CRC error", and short header or seek-table reads.
- 234 (`EINVAL`): an index entry size above `0x3FFFFFFF`.

The decoder keeps its open-time errors:

- 183: "Invalid format", "Invalid number of channels", "Invalid/unsupported sample format.".
- 234: "Missing password for encrypted stream. Please use the -password option".

`-c:a pcm_*` or `-c copy` from PCM into the TTA muxer fails with Native's
`tta muxer supports only codec tta for type audio` (234). Native still creates
an empty output file there; Edge creates none.

Edge refuses explicitly where Native would continue or succeed:

- frame decode errors (Native logs them and drops the frame);
- truncated frame data;
- `-password`;
- negative input seeks;
- more than eight channels;
- encoder inputs other than the PCM codecs listed above (float, `pcm_s8`, `pcm_u16`, ...);
- `-ss`/`-t`/`-to`/`-af`/`-ar`/`-ac` on TTA output;
- time options on stream copy;
- stream copy to anything but TTA;
- every Matroska output (`.mka`/`.mkv`/`.webm`). The repository has no Matroska muxer, although the pinned Native muxer accepts TTA.

The decoder does not check frame CRCs, because `err_recognition` defaults to 0.
That matches Native.

Not implemented:

- framemd5 output (no framemd5 muxer exists yet);
- a TTA ffprobe front end (the tests compare `openTta` with pinned ffprobe instead);
- non-seekable input;
- Workers/R2 runs.

## Evidence

`tests/differential/tta.test.ts` runs the pinned darwin-arm64 reference
(`.build/reference/ffmpeg` and `ffprobe`) at test time. It has 7 tests.

| Area | Cases |
|---|---|
| Raw PCM encode | 211 cases. u8, s16le/be, s24le/be and s32le/be with 1, 2, 3, 6 and 8 channels at 8 kHz, lengths 1, frame−1, frame, frame+1 and 2·frame+137; plus 11025, 44100, 48000 and 96000 Hz, the 48 kHz rows without `-bitexact` (APE tag). 201 are byte-identical; 10 are the tiny-frame refusals, each checked against Native's "put_bits buffer too small" log. |
| WAV encode | 8 cases: u8, s16, s24, s32 and 8-channel, a Native LIST INFO WAV, an empty data chunk, `-map_metadata -1` and declared `-f wav`. |
| Decode | 332 byte comparisons. u8, s16 and s24 TTA with 1 to 8 channels, and a 44.1 kHz stereo file. Outputs are WAV (with and without `-bitexact`), native-format and s16/s32 raw, s24 WAV, AIFF (up to stereo), AU, framecrc, framecrc with `-frames:a 2`, input `-ss` 0.37 and 1.9, output `-ss`/`-t` and `-to`. |
| Copy | 23 comparisons. Copy with and without `-bitexact` for Native-tagged, format 0, bits 12/20, encrypted and format-3 headers, `-f tta`, `-acodec copy` and a stripped APE title; decode of the odd headers; and TTA-to-TTA re-encoding. |
| Demuxer | 5 comparisons with ffprobe: packets (pts/dts/duration/size/pos), stream duration/extradata and APE tags. |
| Errors | 22 Native status comparisons over 11 malformed files, with and without `-f tta`. Plus 2 muxer codec statuses, 12 explicit refusals with no output, 3 byte comparisons where the metadata refusal is lifted, and 3 Node CLI launcher runs. |

`tests/unit/tta.test.ts` has 8 tests:

- An independent restatement of `ttaenc.c` with BigInt C semantics and a word-based `PutBitContext`. It agrees with `encodeTtaFrame` on 168 signal/format/channel/length/buffer-width combinations, including every tiny-frame refusal.
- Decoder round trips for u8, s16 and s32 with 1, 2, 5 and 8 channels, including the short last frame.
- `PRED` against 64-bit arithmetic, CRC32 against zlib, `tta_decode_init` messages and layouts.
- Damaged bitstream, budget and cancellation refusals.
- Demuxer bounded reads, packets, positions, seeks and probe; APE/ID3 handling and statuses.
- Muxer layout, bounded writes, APE tags, duration checks and abort-once.

This scope covers the current darwin-arm64 host only. Linux x86-64 (`BUF_BITS`
64) is modelled but was not run against a Linux reference. No workerd,
production Cloudflare or compatibility certification evidence exists.
