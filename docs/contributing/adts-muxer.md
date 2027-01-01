# ADTS muxer (`-f adts`, `.aac`, `.adts`)

A port of pinned FFmpeg 9.0.2 `libavformat/adtsenc.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`) for AAC stream copy out of MP4/MOV files, for example `ffmpeg -i in.mp4 -vn -c:a copy out.aac`. Output files are byte-identical to the pinned reference. No AAC is decoded or encoded.

Provenance is in `packages/containers/NOTICE-ADTS` and `packages/avcodec/NOTICE-MPEG4AUDIO`. The code is in these files:

| File | Contents |
|---|---|
| `packages/containers/src/adts.ts` | The muxer: `adtsConfigFromExtradata`, `adtsFrameHeader` and `muxAdts`. |
| `packages/avcodec/src/aac/mpeg4audio.ts` | `avpriv_mpeg4audio_get_config2` and `ff_copy_pce_data`, read with the safe `get_bits.h` reader from `mp3/bits.ts`. |
| `packages/containers/src/mp4/aac.ts` | `mp4AudioDecoderConfig`, the esds read of `mov_esds.c`/`isom.c`. |
| `packages/avformat/src/adts-output.ts` | The route: command checks, codec parameters, stream selection and the `init_muxer` checks. |

## Routes

The output format is `-f adts`, or an `.aac`/`.adts` name without `-f`. The extension match ignores case, as `av_match_ext` does.

The input must be declared `-f mp4|mov|m4a`, or be undeclared with an `ftyp` first box. Every selected stream must be stream-copied (`-c copy`, `-c:a copy`, `-acodec copy`, `-codec:a:0 copy`, ...).

Matroska and MPEG-TS inputs are not claimed. Their demuxers do not read AAC tracks yet.

## What is ported

- **`adts_decode_extradata`:**
  - The AudioSpecificConfig is parsed with sync extensions, in the same order as `ff_mpeg4audio_get_config_gb`. That covers explicit SBR/PS signalling (the core object type and core sampling index go into the header), the AOT escape, the 24-bit rate escape, the ALS header and the USAC frame length. The reader then skips to the AudioSpecificConfig-specific bits.
  - The header takes `profile_ObjectType = AOT - 1`, the sampling index and the channel configuration.
  - These are refused with Native's text and `AVERROR_INVALIDDATA` (exit 183):
    - `MPEG-4 AOT %d is not allowed in ADTS`, for any AOT other than 1 to 4, including 0;
    - `Escape sample rate index illegal in ADTS`;
    - `channelConfiguration > 7 is not supported in ADTS`;
    - `960/120 MDCT window is not allowed in ADTS`;
    - `Scalable configurations are not allowed in ADTS`;
    - `Extension flag is not allowed in ADTS`.
  - Channel configuration 0 copies the program_config_element behind an `ID_PCE` marker, up to `MAX_PCE_SIZE`. This includes mixdowns, element tag lists, byte alignment and the comment field. Reads past the extradata return the zero padding, so a 1-byte AudioSpecificConfig gives Native's 6-byte empty PCE.
  - The PCE is written once, between the first header and the first payload. The first frame's `aac_frame_length` counts the PCE.
- **`adts_write_frame_header`:**
  - The 7-byte header has no CRC (`protection_absent = 1`). It sets `adts_buffer_fullness = 0x7ff`, one raw data block, and the `write_mpeg2` ID bit.
  - `ADTS_MAX_FRAME_BYTES` is upstream's `(1 << 14) - 1`, so frames of 8192 to 16383 bytes are accepted. `put_bits` does not assert in release builds, so it ORs the surplus bit 13 into `copyright_identification_start`. The 8192-, 9007- and 16383-byte frames match Native byte for byte.
  - Larger frames fail with `frame size too large: %u (max 16383)` and exit 183.
- **`adts_write_packet`:** empty packets are skipped. A stream without extradata has `write_adts = 0`, so its payloads are written without headers, as Native does.
- **`write_header` / `write_trailer`:** with the default `write_id3v2=0` and `write_apetag=0`, they write nothing.
- **AVOptions:**
  - `-write_id3v2`, `-write_apetag` and `-write_mpeg2` parse as `set_string_bool`. This covers `auto`, `av_match_name` over the true/false lists, and `strtol` narrowed to `int`, so `4294967297` is 1. Values outside [0, 1] fail with `Unable to parse "<name>" option value "<text>" as boolean` and exit 234.
  - Repeated keys follow `av_dict_set`'s move-last-into-slot order, and the first invalid entry is reported.
  - `-write_id3v2 1` and `-write_apetag 1` are refused before any I/O. Their tags carry input and muxer metadata, which is not ported.

## Codec parameters and stream selection

### Codec parameters

`adtsAudioStream` returns the codec, extradata and sample rate that `mov.c` exports for each audio track:

- **Tags other than `mp4a`:** known `ff_codec_movaudio_tags` entries are non-AAC. Unknown tags are refused.
- **An `mp4a` entry without esds, or without a DecoderConfigDescriptor:** AAC without extradata.
- **Object type 0x40, 0x66, 0x67 or 0x68:** AAC, with the DecSpecificInfo as extradata. The `mp4_audio_types` AOTs switch the codec: 29 (the mp3on4 draft), 32 to 34 and 36.
- **Object type 0x69 or 0x6B:** MPEG audio, and no extradata is read. Other object types are refused.

### Sample rate

The sample rate is the AudioSpecificConfig rate, or the extension rate when SBR is signalled. It is `ff_mpa_freq_tab` for the mp3on4 draft.

A zero rate (reserved indices 13 and 14, or an explicit 0) falls back to a media time scale above 1. If no rate results, it stays unset. The AAC decoder rejects those indices, so `find_stream_info` cannot supply a rate, and `init_muxer` then fails with `sample rate not set`.

### Input open failures

`mov_read_header` fails, and ffmpeg exits 183 before any output exists, in three cases:

- a zero-length DecSpecificInfo (`error reading header`);
- an invalid `chan_config` 15 (`Invalid chan_config 15`);
- a too-short ALS config.

These checks run for every audio track while the input opens, not only for the selected one.

### Demuxer configuration hook

`openMp4` receives `adtsAacConfiguration` as its `aacConfiguration` hook. With it, every AAC object type and PCE configuration reaches the demuxer's AAC edit-list path, as every AAC stream reaches `mov_fix_index` natively. The default hook only admits AAC-LC with 1 to 7 channels.

The frame size from this hook only fills zero packet durations, which the adts muxer ignores (`AVFMT_NOTIMESTAMPS`). MPEG audio signalled in an `mp4a` entry takes the same path using the sample entry's rate and channel count, so the codec refusal is reached.

### Stream selection

Selection follows `ffmpeg_mux_init.c`:

- Without `-map`, only the best audio stream is chosen. The muxer has no default video codec, so `map_auto_video` is skipped.
- `-map`, negative maps, `-vn` and `-an` are accepted.
- If no stream is selected, the command fails with `Output file does not contain any stream` and exit 234.
- Automatic selection among several audio tracks where one has a PCE configuration is refused, because Native learns their channel counts by decoding.
- `map_auto_audio` scores `codecpar` channel counts after `find_stream_info`, which opens the AAC decoder and decodes the first packet. For a mono AudioSpecificConfig the decoder reports stereo when PS is signalled (explicit AOT 29 on any core, or a `0x548` sync extension with the flag set) or when SBR is signalled on an AAC-LC core without a PS flag (`decode_ga_specific_config` turns `sbr 1, ps -1` into `ps 1`). The route scores those tracks as stereo, so ties break on the same track as Native. SBR on a Main core, a sync extension with SBR or PS off, and the Native encoder's `0x2b7`/SBR-off config stay mono.
- A mono AAC-LC track with unknown SBR (no sync extension, or an SBR rate equal to the core rate) turns stereo only if its first packet carries implicit SBR data. This is not decoded here: a track is chosen only if it wins for either count, otherwise automatic selection is refused with `use -map`.

### Streamcopy and `init_muxer`

- `of_streamcopy` drops packets before the first keyframe.
- `init_muxer` checks run in stream order, each failing with exit 234:
  - `sample rate not set`;
  - `adts muxer does not support any stream of type video`;
  - `adts muxer supports only codec aac for type audio`;
  - `adts muxer does not support more than one stream of type audio`.
- `adts_init` runs after those checks.

## Differences from Native

- **No empty files.** Native opens the output before `avformat_write_header`, so its header failures leave a 0-byte file. Its frame-size failure leaves the frames written before it. Here the exit status and message match, but no file is created, as in [gif.md](gif.md). The frame-size check uses the packet sizes before the output opens.
- **Refused before any output (exit 1):**
  - `-write_id3v2 1` and `-write_apetag 1`;
  - encoding, meaning no `-c:a copy` (Native transcodes with its AAC encoder);
  - non-MP4 inputs, and undeclared inputs whose first box is not `ftyp`;
  - more than one input or output;
  - other options (`-ss`, `-t`, `-metadata`, `-copyts`, ...);
  - unknown audio sample entry tags and object types;
  - esds descriptors that `mov.c` would read past the box.
- **Demuxer limits that apply to every MP4 route:**
  - Version-1/2 sound sample entries are refused. Native `.mov` output uses them.
  - QuickTime `wave` extensions are refused.
  - Edit lists on non-AAC `mp4a` object types other than MPEG audio are refused before Native's codec refusal (`Trimming MP4 edits are not implemented`).
- **Not ported:** the AV_PKT_DATA_NEW_EXTRADATA side-data path of `adts_write_packet`, which no MP4 input produces.

## Evidence

`tests/differential/adts-muxer.test.ts` compares complete files with the pinned reference through the backend API on the Node filesystem and through the Node CLI launcher:

- **Native-encoded AAC:**
  - all 13 sampling rates;
  - 1 to 7 default channels (3 and 7 through PCEs);
  - quad, hexagonal, 7.1(wide), 2.1, 4.0, 5.0(side) and 6.0 layouts;
  - `-aac_pce 1`, `mpeg2_aac_low` and a faststart file;
  - a 30-second stream, also with 4 KiB writes;
  - 9 command spellings (declared mp4/mov/m4a, `-f adts`, `.adts`, `.AAC`, maps, bitexact flags).
  - Native 7.1 signals channel configuration 12, which is refused with Native's message.
- **AVOptions:** 12 `write_mpeg2` values, disabled tags, repeated keys, 6 invalid booleans and 2 dictionary-order failures.
- **AudioSpecificConfig rewrites** of a Native file:
  - 23 accepted configurations: AOT 1 to 4, explicit SBR/PS, sync extensions, reserved indices, channel configurations 1 to 7, and PCEs with mixdowns, the largest element lists and a 200-byte comment;
  - object types 0x66/0x67/0x68;
  - 17 refusals (14 muxer and codec refusals, 3 input failures).
- **Large frames:** 14-bit sizes, and frame sizes above 16383.
- **Stream selection:** two audio tracks, video plus audio, video only, `-an`, and mp2/flac/alac/MPEG-audio-in-mp4a codec refusals.
- **Frozen MP4 corpora:** all 2525 inputs of the `compat/behavior-specs/mp4-*` corpora:
  - 1582 byte-identical files;
  - 432 `Escape sample rate index illegal in ADTS`;
  - 499 `Output file does not contain any stream`;
  - 12 `sample rate not set`.
  - Each failure has Native's status and message, and no output file.

`tests/unit/adts-muxer.test.ts` checks the port against naive bit-string restatements:

- the header (500 random configurations, plus the observed 14-bit headers);
- GASpecificConfig parsing (every AOT, index and channel combination);
- 300 random PCEs;
- every refusal;
- the esds reader;
- the codec mapping;
- `set_string_bool`;
- the command checks, which need no I/O.
