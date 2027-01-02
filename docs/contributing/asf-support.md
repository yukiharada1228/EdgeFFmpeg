# ASF/WMV demuxer scope

EdgeFFmpeg ports the default `asf` demuxer, `libavformat/asfdec_f.c`. It does not port `asf_o` (`asfdec_o.c`), the `asf_stream` muxer, or DRM decryption. The `asf` muxer is ported for WMA audio encoded from PCM WAV (see [wma-encoder-asf-muxer.md](wma-encoder-asf-muxer.md)); ASF stream copy into it is not. The port has three layers:

| File | Role |
|---|---|
| `packages/containers/src/asf/` | The demuxer itself. `io.ts` holds the AVIOContext end-of-file semantics. `header.ts` holds `asf_read_header` and its object readers, plus `ff_get_wav_header`, `ff_metadata_conv` and `av_dict_set`. `packets.ts` holds `asf_get_packet`, `asf_read_frame_header`, `asf_parse_packet` and `asf_read_packet`. `codecs.ts` holds the scoped tag tables and `get_audio_frame_duration`. `language.ts` holds `ff_convert_lang_to`. It exports `openAsf`, `probeAsf`, `AsfPacketReader` and `AsfError` from `@edge-ffmpeg/containers`. |
| `packages/avformat/src/asf/demux.ts` | The `libavformat/demux.c` layer over the demuxer: `wrap_timestamp` for the 32-bit pts, `compute_pkt_fields`, the `avformat_find_stream_info` packet buffer and termination rules, `ff_rfps_add_frame` and `ff_rfps_calculate`, and `estimate_timings`. It exports `openAsfDemux`. |
| `packages/avformat/src/asf/copy.ts`, `probe.ts` | The `ffmpeg -c copy -f framecrc` route, and the container fields of `ffprobe -show_format -show_streams`, exported as `probeAsfInput`. |

ASF is a dedicated backend outside the PCM container registry (see [Container registry](container-registry.md#dedicated-backends)). The dispatcher routes `-f asf`, and any undeclared input whose first 16 bytes are the ASF header object GUID. That probe is `asf_probe`: it scores 100 on the GUID and otherwise 0, so no extension is consulted.

## Scoped subset

These streams are accepted. Any other stream in the file refuses the whole input, because native's stream probing of that stream (parsers and decoders) would change shared timing.

- Video (`ff_codec_bmp_tags`, exact-case tags whose first table match is the codec):
  - `wmv1` (`WMV1`);
  - `wmv2` (`WMV2`, `GXVE`);
  - `msmpeg4v2` (`MP42`, `DIV2`);
  - `msmpeg4v3` (`MP43`, `DIV3`, `MPG3`, `DIV4`, `DIV5`, `DIV6`, `DVX3`, `AP41`, `COL0`, `COL1`).
- Audio (`ff_wav_codec_get_id`, including `WAVEFORMATEXTENSIBLE` with a `KSDATAFORMAT_SUBTYPE` GUID and its channel mask):
  - `pcm_u8`, `pcm_s16le`, `pcm_s24le`, `pcm_s32le`, `pcm_s64le`, `pcm_f32le` and `pcm_f64le`;
  - `pcm_alaw` and `pcm_mulaw`;
  - `adpcm_ms`, `wmav1` and `wmav2`.

  None of these has a libavcodec parser, so `AVSTREAM_PARSE_FULL` falls back to raw packets, as it does natively.

### Header

The header objects are read in native order. Objects after the header object are read too, because `asf_read_header` is not bounded by the header object size. The objects handled are:

- file properties: preroll, flags, min/max packet size (`min_pktsize >= 2^29` exits 183) and `creation_time` through `ff_dict_set_timestamp`;
- stream properties: `st->duration = play_time/10000 - preroll` when not broadcast and the file size is within 5% of the header's. This object also carries the WAV header, or the BITMAPINFOHEADER and its extradata, and the audio error-correction spread (`ds_span`).
- extended stream properties: the leak rate as the fallback stream `bit_rate`, the language index, and payload extension systems. `continue` without a seek, so an embedded stream properties object is read next.
- header extension (`head1`): its sub-objects are read by the same loop.
- content description: title, author, copyright and comment (the rating is skipped).
- extended content description, metadata and metadata library objects. These follow the `get_tag`/`get_value` rules:
  - BOOL is 32-bit in extended content and 16-bit in metadata objects;
  - `xmp*` keys are skipped;
  - GUID and other byte arrays are ignored;
  - empty values are not set;
  - the value length of the extended content is forced even when it is odd;
  - `AspectRatioX/Y` go per stream, or to stream 0 for the file.
- language list: two-letter primary tags go through `ff_convert_lang_to`, including its `bsearch` over the unsorted ISO 639-1 table. `zh`, `yo`, `zu` and the deprecated `in`/`iw`/`ji`/`jw`/`mo`/`sh` resolve to nothing there, as native does.
- marker objects (chapters are not carried by any scoped output) and unknown objects are skipped.

Global metadata then goes through `ff_metadata_conv(ff_asf_metadata_conv)`. That conversion keeps `av_dict_set`'s replacement order (the last entry moves into the replaced slot) and the `MULTIKEY|DEDUP` duplicates, such as two `encoder` tags.

Native open failures are mirrored with native's exit status and no output:

- a wrong header GUID, a WAV header shorter than 14 bytes, a sample rate of 0 or less, an object smaller than 24 bytes and `min_pktsize >= 2^29` exit 183;
- an unknown stream type GUID exits 255 (`-1`).

### Data packets

The parser handles ECC detection:

- standard `0x82 00 00`, including the 32 KiB resync search once it is detected;
- no ECC byte at all.

It also handles:

- all three 2-bit length types for the packet length, sequence and padding, and for the replicated data, offset, media object number and segment length;
- single and multiple payloads, and fragmented media objects reassembled by offset;
- continuations without a start, which are skipped;
- restarted objects: the partial object is freed;
- out-of-order fragments, zero-filled through `pkt_clean`;
- replicated data of 8 bytes or more, with object size, presentation time and the skipped payload extension data (fixed and `0xFFFF` variable sizes);
- compressed payload groups (replicated length 1): sub-payload times start at the offset field and advance by the delta;
- explicit padding, and the implicit padding added when the packet length is below `min_pktsize`;
- short trailing reads kept as `av_shrink_packet` partial packets.

Packet DTS is the presentation time minus the preroll. Audio packets are always key frames.

### Timestamps, durations and stream probing

The 32-bit wrap reference comes from the first timestamp. `pts = dts` because there is no decode delay. Audio durations use `floor(frame_duration * 1000 / sample_rate)`:

- PCM uses exact bits per sample;
- ADPCM MS uses block alignment;
- WMA uses its CBR bit-rate formula.

The `avformat_find_stream_info` loop is ported for these streams. It reads until:

- every audio stream has a first DTS;
- every video stream has 40 DTS intervals (a 1/1000 time base doubles `fps_analyze_framecount`);
- a stream reaches 5 s of analysis;
- 5,000,000 bytes have been read;
- or the input ends.

Video packets read during probing carry no duration, because `r_frame_rate` is not known yet. Later video packets get `floor(1000 * r.den / r.num)`.

`r_frame_rate` comes from `ff_rfps_calculate`, through the duration GCD or the standard-rate error minimisation. Its accumulations are computed with the `fmadd`/`fmsub` contractions that the darwin-arm64 reference object code of `ff_rfps_add_frame` and `ff_rfps_calculate` uses (`duration_error[j][1][i] += error*error` and the `sum/n - a*a` variances; `objdump` of `libavformat/demux.o`). `avg_frame_rate` copies `r_frame_rate` when the mean interval agrees within 1 tick. If there is no estimate, the fallback is 1000/1.

`estimate_timings` uses stream durations when the header provides them, and otherwise the bit-rate estimate. It then applies `update_stream_timings` for the format start, duration and bit rate (`filesize * 8e6 / duration` as a double).

### `ffmpeg -c copy -f framecrc`

The accepted options are:

- global: `-y`, `-n` and `-hide_banner`;
- input: `-f asf`;
- output:
  - `-c`/`-codec` with an empty, `v`, `a`, `v:N`, `a:N` or `N` specifier, and `-vcodec`/`-acodec`. Every selected stream must be `copy`.
  - `-map 0`, `0:N`, `0:v`, `0:a`, `0:v:N` and `0:a:N`;
  - `-vn` and `-an` (not together with `-map`);
  - `-bitexact` and `-fflags +bitexact`;
  - `-f framecrc`, which is required.

Without `-map`, the streams are chosen by `map_auto_video` (the largest `width*height`, with a bonus for streams that got packets during probing) and then by `map_auto_audio` (the most channels, with the same bonus). Streams that are not selected are discarded in the demuxer after probing, as `ist->st->discard` does natively.

The timestamp pipeline applies these steps in order:

1. The `ts_fixup` wrap correction against the input start time.
2. `ts_offset = -start_time`, or 0 when the start time is unset.
3. The 30-hour `dts_error_threshold` check. A jump beyond it is refused.
4. `of_streamcopy`: leading non-key packets are dropped, and audio PTS follows DTS.
5. `mux_fixup_ts`: framecrc is `AVFMT_TS_NONSTRICT`, so a lower DTS is raised to the previous one.
6. `guess_pkt_duration`: video uses `avg_frame_rate`, audio uses the frame duration.
7. `ff_interleave_packet_per_dts`: a merge by DTS, with ties broken by the lower output index.

The framecrc header has these lines:

- `#extradata`, with an Adler-32 over the extradata;
- `#software`, unless bitexact;
- `#tb`, `#media_type` and `#codec_id`;
- for audio, `#sample_rate` and `#channel_layout_name`. The layout is the channel mask, otherwise `guess_input_channel_layout`'s default layout, otherwise `N channels`.
- for video, `#dimensions` and `#sar`. The SAR comes from the ASF aspect metadata, otherwise it is 0/1, because the scoped decoders set none.

The output is created only after a first validation pass over every packet. A second pass writes the same rows.

### ffprobe

`probeAsfInput(source, filename, budget)` returns the `-show_format -show_streams -of json` fields that the demuxer and stream probing determine. For streams:

- index, codec name and long name, type, tag string and tag;
- width and height, `has_b_frames` 0, and SAR/DAR when the SAR is known;
- sample rate, channels, channel layout (masks only), bits per sample and `initial_padding` 0;
- `r_frame_rate`, `avg_frame_rate` and the time base;
- `start_pts`/`start_time` and `duration_ts`/`duration`;
- `bit_rate`, `extradata_size` and disposition;
- tags, as ordered pairs so duplicates survive.

For the format: filename, stream counts, name and long name, start time, duration, size, bit rate, probe score 100 and tags. `asfProbeDecoderFields` lists the native fields that come from the opened decoder and are not produced: `pix_fmt`, `sample_fmt`, `coded_width`/`coded_height`, `level`, `profile`, color fields and the like.

## Refused explicitly (native accepts)

These are refused before any output is opened, with exit 1 and a message naming the reason:

- DRM: content encryption (`DRM protected stream detected, decoding will likely fail!`, native's warning text) and extended content encryption (`Ext DRM protected stream detected, ...`);
- broadcast files and data objects smaller than 100 bytes, because native then parses until EOF through any trailing index;
- a data object or header object that extends past the end of the file, and truncated video extradata;
- codecs outside the subset (MP3, MP2, AAC, WMA Pro/Lossless, WMV3/VC-1, MPEG-4, H.264 and so on), JFIF/MJPEG streams, command (data) streams, DVR-MS embedded audio, XMA2 and HE-AAC WAV headers, and WAVEFORMATEXTENSIBLE subformats outside `KSDATAFORMAT_SUBTYPE`;
- video with `bits_per_coded_sample <= 8` and extradata, which native sends as palette side data;
- streams native stream probing cannot get codec parameters for: video without dimensions, audio without channels, WMA the native decoder will not open (no block alignment or bit rate, over 50 kHz, over 2 channels) and ADPCM MS over 6 channels;
- audio descrambling (`ds_span > 1`);
- payload extension systems of type `0x2A`, which switch to 64-bit PTS and make `ts_is_pts` permanent, and of type `0x54`, which changes the SAR from packets;
- `WM/Picture` and `ID3` byte arrays, which native turns into attached-picture streams or ID3 metadata;
- metadata that is not valid UTF-8 after conversion, and `creation_time` outside years 1000 to 9999;
- every option not listed above, and every output except `-f framecrc`;
- `-ss` input seeking. This is a documented known difference: native seeks through the simple index object or `asf_read_pts` and is not mirrored. Use the whole input.

`tests/differential/asf.test.ts` checks that native exits 0 on each of these fixtures, and that the port exits 1 with no output.

## Evidence

All of the evidence below is against the pinned darwin-arm64 reference (`.build/reference/ffmpeg` and `ffprobe`, commit `946fcce07b6d`).

`tests/differential/asf.test.ts` has 5 tests. They run 233 byte-exact framecrc comparisons and 145 ffprobe field comparisons (every produced field equal, and native's extra fields only the declared decoder fields). They also run 29 refusal and native-error checks.

- Reference-written video:
  - `wmv1`, `wmv2`, `msmpeg4` and `msmpeg4v2` at 10, 30000/1001, 24000/1001, 7.5 and 60 fps, with `-c copy` and `-c:v copy -bitexact`, plus ffprobe;
  - six lengths (0.04 s to 12 s) around the 41-frame and 5-second probing limits;
  - SAR 0 and 4/3.
- Reference-written audio: 11 codecs × 8000/44100 Hz × mono/stereo, undeclared and `-f asf` with `-bitexact`, plus ffprobe; and 6-channel s16, 3-channel s24 and 4-channel f32 (mask layouts).
- Interleaved audio and video:
  - 12 codec/rate combinations, a 7 s file, global metadata, three language-tagged audio streams and two video streams, each with framecrc and ffprobe;
  - eight stream selections (`-map` forms, duplicate maps, `-vn`, `-an`) on three files.
- 25 synthetic data-packet layouts and 29 synthetic header layouts from `tests/helpers/asf-writer.ts`, each with framecrc and ffprobe. They cover:
  - fragments, multiple payloads, five mixes of length-type widths and the padding forms, compressed groups (multiple, mixed and single payload), no ECC and implicit padding;
  - lost and restarted fragments, non-monotonic, late and early timestamps, and zero preroll;
  - two audio streams, a trailing simple index, a file-size mismatch (bit-rate durations), 24-bit 3-channel, extensible 5.1, float, A-law with an inconsistent byte rate (overridden by `compute_bitrate`) and a 14-byte WAVEFORMAT;
  - content and extended content with every value type, overriding tags, per-stream, global and metadata-library aspect ratios, language lists (including the 16 bsearch edge codes), an embedded stream properties object, payload extension data, markers, unknown objects, the creation time and objects before the file properties.
- Refusals: 15 scope refusals (native exits 0), 7 native open failures with matching exit status (183, 255), 6 option refusals, and non-framecrc output.

`tests/unit/asf.test.ts` has 11 tests. They cover:

- reassembly against an independent restatement (every object back whole, in order, with `DTS = time - preroll`) across fragments, multiple payloads, four width/ECC mixes, two streams and compressed groups;
- lost fragments;
- bounded reads (the probe reads exactly 16 bytes, and opening never touches the data packets);
- header parsing into codec parameters, dictionary order, SAR and language;
- `av_dict_set` and `ff_dict_set_timestamp` semantics, the language table, and frame-duration formulas;
- `r_frame_rate`/`avg_frame_rate` for 25, 29.97, 23.976 and single-frame inputs, with the probed packets left without a duration;
- budget, truncation, cancellation and native-status refusals;
- CLI routing by magic and by `-f asf`, a restated framecrc, `-n` with an existing output, and exit 183 for a non-ASF `-f asf` input.

Not verified:

- Workers (workerd) runs.
- The Linux x86_64 reference. On the `linux-x64` numeric profile the dispatcher passes `fusedRfps: false`, which computes the rfps accumulations as separate IEEE operations; no Linux oracle run backs this.
- Inputs larger than the test fixtures.
