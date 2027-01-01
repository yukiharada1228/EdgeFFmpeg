# Monkey's Audio (APE) decoder and demuxer

This item ports the Monkey's Audio decoder (`decoder.ape`, `codec.ape`) and demuxer (`demuxer.ape`) from the pinned FFmpeg 9.0.2 tree, with the APEv2 tag reader, input seeking, ffprobe fields and FLAC encoding of the decoded audio. Decoded output is byte-exact with the pinned arm64 Native reference for file versions 3800-3990 at every compression level the fixtures cover, 8/16/24-bit, mono and stereo.

## Layout

| File | Role |
|---|---|
| `packages/avcodec/src/ape/decoder.ts` | `apedec.c`: `ape_decode_init` (sample formats, level and extradata checks), `ape_decode_frame` (the byte-swapped packet with the pre-3950 two-byte overread, nblocks/offset, the 4608-sample `max_samples` split, whole frames before 3930), the range coder, `ape_decode_value_3860/3900/3990`, `decode_array_0000`, every entropy coder variant (0000, 3860, 3900 with the stereo backpedal, 3930, 3990), the 3800 predictors (`filter_fast_3320`, `filter_3800`, `long_filter_high_3800`, `long_filter_ehigh_3830`), `predictor_update_3930`, the 64-bit `predictor_update_filter` with the 24-bit interim mode and `predictor_decode_mono_3950`, the NN filters (`do_apply_filter` for both adaption rules) and `lossless_audiodsp.c`'s C `scalarproduct_and_madd_int16` (the implementation the arm64 build selects). |
| `packages/containers/src/ape.ts` | `ape.c`: `ape_probe`, `ape_read_header` (the 3980+ descriptor and the older header layouts, peak level, seek elements, the stored WAV header skip, the seek table, the 4-byte frame alignment `skip`, the final frame size from the file size, the pre-3810 bit table), `ape_read_packet` (the 8-byte nblocks/skip prefix, short reads at EOF, `invalid packet size`), `ape_read_seek` (`ff_index_search_timestamp` with `AVSEEK_FLAG_BACKWARD`); the APEv2 reader is `ff_ape_parse_tag` shared with `wv.ts`. |
| `packages/avformat/src/ape-decode.ts` | Option planning and refusals, the decoded-audio source for the shared PCM passes (`executeDecodedAudioTransform`), the FLAC path, metadata (`copy_meta`, `-metadata`, muxer identification). Routed from `packages/avformat/src/index.ts` after WavPack (`-f ape`, or an undeclared input `ape_probe` claims). |
| `packages/avformat/src/ffprobe/ape.ts` | ffprobe stream/format fields, detection in `ffprobe.ts` (`-f ape` or `ape_probe` score 100). |

## Decoder behaviour ported

- Output formats as Native selects them: `u8p` (8-bit), `s16p` (16-bit), `s32p` (24-bit samples shifted left by 8); `bits_per_raw_sample` is the coded size. Each `ape_decode_frame` call yields at most 4608 samples; a packet is sent again until consumed, as `decode.c` keeps a partially consumed packet, and only its first frame carries the packet pts.
- Integer arithmetic follows the C types: uint32 wraps in the range coder and rice state, int16 stores in the NN filter, truncating division in the decorrelation, int32 narrowing of the 64-bit predictor sums (and `APESIGN`'s int32 argument), the `int32_t predictionA` of the 3950 mono predictor. The 64-bit predictor state is held exactly in doubles; products beyond 2^50 fall back to BigInt, and a state beyond 2^53 (never produced by an encoder) is refused rather than approximated.
- The 24-bit interim mode: both passes while undecided, the `FFNABS` overflow check switching `interim_mode`, the per-call reset of the history pointer, and the broken-pass results Native keeps when both passes overflow.
- Errors: `Packet is too small`, `Incorrect offset passed`, `Invalid sample count`, `Error reading frame header` and `Error decoding frame` (the range coder running past the packet, `Too many bits`) drop the rest of the packet and decoding continues, as in Native; the 3900 coder's `Too many bits` returns the error code as a sample without failing, literally. CRCs are not checked (`err_recognition` defaults to 0).
- The pre-3810 frame flags quirk (flags read from the byte pointer while the CRC came from the bit reader) and the safe big-endian bit reader reading zeros past the packet are reproduced.

## Demuxer, seeking and metadata

- Detection: `ape_probe` on the first bytes of an undeclared input (`MAC ` at offset 0, whatever the file name), or `-f ape`. Versions outside 3800-3990 fail with Native's `Unsupported file version - X.YY`.
- Seeking (`-ss` on the input): `avformat_seek_file` rescales the target with `av_rescale` (round half away from zero) and `ape_read_seek` starts at the last index entry (Monkey's Audio frame) at or before it; decoding restarts there and the accurate-seek trim drops the samples before the target. A seek past the end selects nothing. Input `-t`/`-to`, output `-t` and `-frames:a` go through the same shared passes as FLAC input.
- APEv2 text items are the input's global metadata (`av_dict_set` semantics: case-insensitive replacement by swap-with-last, C-string values). `copy_meta`, `-metadata`, `-map_metadata -1` and the muxer's `encoder` tag (`Lavf63.1.102` unless `-bitexact`) apply.

## Outputs

- PCM through the shared decoded-audio passes: raw PCM formats, WAV, AIFF, AU and `framemd5` with any PCM codec those muxers take, through the `audioconvert.c` conversions of the auto-inserted `aresample`. The `u8p` output is carried as `(x - 0x80) << 8` 16-bit samples, the exact first step of every swresample conversion from u8, so every output matches Native's u8 path.
- FLAC (`-f flac`, a `.flac` output, `-c:a flac`): the flacenc.c port with the encoder frame size ffmpeg uses (the first filtered frame: the first decoder frame as the seek and recording trims cut it, so 4608 without a seek; `select_blocksize` when nothing is selected), 8/16-bit as 16-bit and 24-bit as 24-bit FLAC, the flac encoder options of the WAV route, and a VORBIS_COMMENT holding the final global metadata after `ff_metadata_conv` (`Comment` becomes `DESCRIPTION`, `ALBUMARTIST` stays). A first frame outside 16..65535 samples fails with Native's `invalid block size` and status 234 (73728-sample frames of extra high and pre-3930 files, a one-sample tail after a seek).

## Refused before any output

Leading ID3v2 tags (Native fails on them too), binary APE items (cover art and attachments become streams in Native), more than two channels and other sample sizes (Native's decoder refuses them too), pre-3930 files at compression levels 1000 and 3000 (no Native-verified sample exists: current encoders write version 3990 and the FATE suite has only normal and extra high files), the `max_samples` decoder option, filters, `-ac`/`-ar`/`-sample_fmt`, output `-ss`/`-to`, stream copy (FFmpeg has no APE muxer), `-c:a flac` into other muxers, frame limits and zero-sample recording limits with FLAC output, metadata into WAV/AIFF/AU (use `-map_metadata -1`), `creation_time` metadata, decode errors that leave a timestamp gap (a failed packet followed by more packets), negative seeks, and a decode error rate above `-max_error_rate` (Native writes its output and exits with status 69).

## Fixtures

- `tests/fixtures/ape/*.ape`: made by the Monkey's Audio SDK 13.74 console encoder (`mac`, 3-clause BSD; `tests/fixtures/ape/generate.mjs`, file version 3990) from deterministic signals: levels 1000-5000, 8/16/24-bit, mono/stereo, pseudo-stereo, silence, full-scale anti-phase 24-bit (interim mode), several Monkey's Audio frames, a 17-sample file and an APEv2-tagged file. The unit test checks the decoder against the source signals themselves (`tests/helpers/ape-signal.ts`).
- `tests/fixtures/ape/fate/*.ape`: leading byte ranges of FFmpeg FATE suite samples (`tests/fixtures/ape/fate/extract.mjs`, provenance and hashes in `manifest.json`): Monkey's Audio 3.80, 3.88, 3.89b1, 3.91b1 and 3.94b1 (file versions 3800, 3880, 3890, 3910, 3940) at normal and extra high, the 24-bit interim-mode samples and a 3990 insane mono file. The full FATE files (including 3.92b2 and the uncut 3.80-3.94 sets) were also decoded locally with samples identical to Native.

## Evidence

Pinned macOS arm64 reference (`.build/reference/ffmpeg`, `.build/reference/ffprobe`):

- `tests/differential/ape.test.ts` (complete-file comparisons)
  - 25 encoder-made fixtures and 13 FATE samples, each as s16 WAV, raw s32, framemd5, FLAC and FLAC `-bitexact` (190 comparisons; the three FATE files whose first frame has 73728 samples fail FLAC encoding with status 234 in both).
  - Every PCM output for u8p/s16p/s32p fixtures: seven raw formats, six WAV codecs, AIFF, AU and three framemd5 codecs (90 comparisons).
  - Input seeks on frame and split boundaries, inside frames, on pre-3930 whole frames and past the end, and input/output recording limits and frame limits, as WAV, framemd5 and FLAC (91 comparisons).
  - APEv2 tags into FLAC (duplicate keys, NUL-truncated values, key conversion, an input `encoder` item, `-metadata`, `-map_metadata -1`, `-bitexact`, FLAC encoder options) and into raw/framemd5 outputs.
  - Truncated, padded, odd-sized and corrupted inputs (WAV, framemd5, FLAC), detection of extension-less and misnamed inputs, `-f ape -c:a ape`, ffprobe `-show_format -show_streams` in the default, JSON and flat writers for every fixture, the `ffmpeg` and `ffprobe` CLI launchers, and the refusals above, each checked to leave no output file.
- `tests/unit/ape.test.ts`: `scalarproduct_and_madd_int16` against a naive BigInt restatement, the demuxer tables against an independent reading of every fixture header and seek/bit table, the backward index search against a linear scan, packets, APEv2 dictionary semantics and refusals, decoder init and packet errors, the lossless decode of every encoder-made fixture against its source signal with the 4608-sample split, whole-frame decoding before 3930, command planning, the FLAC frame-size rule against a per-sample restatement, and the VORBIS_COMMENT layout.

## Not covered

Seeking on nonseekable inputs, ID3v2-prefixed inputs, cover art streams, pre-3930 fast/high files, 32-bit and multichannel Monkey's Audio (Native refuses them too), filters and conversions after decoding, Workers/R2 runs and Linux reference evidence.
