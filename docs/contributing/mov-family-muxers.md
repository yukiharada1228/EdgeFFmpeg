# MOV-family muxers: mov, ipod, 3gp, 3g2, psp

`packages/containers/src/mp4/mov-variant.ts` writes the `mov`, `ipod`, `3gp`, `3g2` and `psp` muxers of the pinned
`libavformat/movenc.c` (commit `946fcce0`) for the existing one-input/one-output MP4 stream-copy path. Output is
byte-exact with the pinned Native reference on the scoped subset below, unlike the `mp4` muxer, which remains a
packet-level claim. See `packages/containers/NOTICE-MOVENC`.

```ts
await ffmpeg.exec(['-i','/in.mp4','-c','copy','-fflags','+bitexact','-f','mov','/out.mov']);
await ffmpeg.exec(['-i','/in.mp4','-map','0:a','-c','copy','/out.m4a']); // ipod, ftyp 'M4A '
```

## Modules

- `mov-variant.ts`: `buildMovVariant(plan, streams, options)` returns the header, the `moov` and the media length;
  `muxMovVariant(output, plan, streams, packets, options)` owns the output transaction (header, plan-ordered
  payloads, trailing `moov`; abort on any mismatch, budget error or cancellation). `MOV_LIBAVFORMAT_IDENT` is
  `Lavf63.1.102`.
- `mov-variant-source.ts`: `inspectMovVariantSource(handle, options)` reads the source `moov` again for the facts
  `mov.c` turns into codec parameters and metadata: `handler_name` (`mov_read_hdlr`, including the Pascal-length
  strip for `qt  ` sources; `title_str[0]` is a signed `char` on the pinned arm64 reference, so a Pascal length of
  128 or more never matches and the byte stays in the name), the last stbl `sdtp` (`mov_read_sdtp`), the stsz/stz2 byte total and stts totals, the mdhd timescale, `st->duration` at
  `mov_build_index` time (mdhd clipped by stts; edit lists are applied later and do not change `bit_rate`), and the
  tkhd size.
- `mov-variant-plan.ts`: `checkMovVariantCodecs(selected, mode)` and `describeMovVariantStreams(...)` produce the
  codec parameters that ffmpeg stream copy hands to `movenc.c`.
- `mux-metadata.ts`: the mvhd/tkhd/mdhd/elst clock arithmetic of the MP4 writer is now the shared
  `planMp4Timing(tracks)`; `buildMp4Metadata` output is unchanged.
- `packages/avformat/src/mp4-copy.ts`: output selection, then (MOV family only) the codec checks, source inspection
  and stream description, all before the output opens.

## Selection

- `-f mov|ipod|3gp|3g2|psp`, or the extension as `av_guess_format` picks it: `.mov`, `.m4a`/`.m4v`/`.m4b` (ipod),
  `.3gp`, `.3g2`, `.psp`. `.mp4` keeps the `mp4` muxer, which is registered before `psp`.
- Input `-f mp4|mov|m4a|3gp|3g2` all name the single pinned `mov,mp4,m4a,3gp,3g2,mj2` demuxer (demuxer.m4a,
  demuxer.3gp and demuxer.3g2 are pure aliases of demuxer.mov on this path).
- Maps, `-an`/`-vn`, codec stream specifiers and the copy plan are those of [MP4 mux](mp4-mux.md). Every stream
  must be `copy`.
- `-fflags bitexact|+bitexact` or output `-bitexact` set `AVFMT_FLAG_BITEXACT`. Without it, `mux.c` sets the
  `encoder` metadata to `Lavf63.1.102`: MOV writes `udta/©swr` (language `und`, 0x55C4), ipod writes
  `udta/meta/ilst/©too`. 3gp/3g2/psp write no movie `udta` for these inputs. Input-side bitexact flags do not
  affect the output.

## Container layout (per `movenc.c`)

- **ftyp.** mov `qt  `/0x200 with `qt  `; ipod `M4V ` (any video) or `M4A `; 3gp `3gp6`/0x100 with H.264, else
  `3gp4`/0x200; 3g2 `3g2b`/0x20000 with H.264, else `3g2a`/0x10000; psp `MSNV`. Non-MOV modes list the major
  brand, `isom`, `iso2` and `avc1` when a stream is H.264. PSP follows with `uuid PROF` (frame rate
  `num*0x10000/den` of the stream `avg_frame_rate` from stts totals, kbit rates truncated, video capped at
  `800 - audio`).
- **mdat.** An 8-byte `wide` (MOV) or `free` placeholder, then `mdat`. Above `UINT32_MAX - 8` media bytes the
  placeholder becomes `size=1 'mdat'` with a 64-bit size. `co64` is used when the last sample's absolute position
  exceeds `UINT32_MAX`.
- **moov.** mvhd, then one trak per stream with samples (no `iods`: `skip_iods` defaults to 1). tkhd/elst/mdhd
  clocks come from `planMp4Timing`. mdhd languages: MOV uses `ff_mov_iso639_to_lang(lang, 0)` (Macintosh index,
  else 32767), the others the packed ISO-639 code. `hdlr`: MOV `mhlr` with a Pascal name plus a minf
  `dhlr`/`url `/`DataHandler`; the others a zero component type and a C string. The name is the source
  `handler_name`, else `VideoHandler`/`SoundHandler`. PSP ends every trak with `uuid USMT`.
- **stbl.** stsd, stts, stss (video, only when not every sample is a sync sample), sdtp (video, when any
  sample is disposable: `mov_read_packet` flags a sample whose source `sdtp` `sample_is_depended_on` is 2 as
  `AV_PKT_FLAG_DISPOSABLE`, and `mov_write_sdtp_tag` writes `dependent` 2/1 by sync sample and `reference` 2 for
  disposable samples, every other field 0), ctts (video with any
  composition offset, version 0), stsc, stsz (one size when all are equal), stco/co64, and AAC `sgpd`/`sbgp`
  `roll` (distance -1) in every mode. Chunks follow `build_chunks`: file-contiguous samples of a track merge
  while the chunk stays below 1 MiB.
- **Video entries.** MOV writes vendor `FFMP` and quality 0x200/0x200 and copies the source compressor name
  (`encoder` stream metadata, at most 31 bytes); the other modes write zeros and an empty name. Depth 0x18, no
  colour table. `mp4v` gets an `esds`, H.264 its `avcC` (ipod appends the iPod `uuid`), MJPEG a `fiel` (0x0100).
  `pasp` carries the codec SAR: the container `pasp`, else the decoder's (H.264 SPS VUI, MPEG-4 VOL
  `aspect_ratio_info` through `ff_h263_pixel_aspect`).
- **Audio entries.** AAC is `audio_vbr`, so MOV writes SoundDescription v1 (compression id -2, 1024 samples per
  packet, bytes per sample 2) with `wave` (`frma`, `mp4a`, `esds`, terminator) and a `chan` tag (mono 0x640001,
  stereo 0x650002; omitted when another mono AAC track has the same language and tag, `multichannel_as_mono`).
  The other modes write v0 with the rate halved while above 65535 and a bare `esds`.
- **esds.** `calculate_mpeg4_bit_rates` without CPB side data: average `bytes*8*timescale/track_duration`
  (uint64, truncated to 32 bits), maximum `max(codecpar bit_rate, average)`, buffer 0. The codecpar `bit_rate` is
  `mov_build_index`'s `stream_size*8*time_scale/st->duration` of the source.

## Codecs and refusals

Scoped codecs: H.264 (`avc1` with an ISO `avcC`), MPEG-4 Part 2 (`mp4v`, object type 0x20), AAC-LC (`mp4a`,
object type 0x40, 1024-sample frames, 1 or 2 channels, media timescale equal to the sample rate) and MJPEG
(`jpeg`, MOV only, progressive `fiel`, three-component frames).

Native refusals, reproduced with the Native message and exit status 234 (`AVERROR(EINVAL)`) before any output is
opened, in Native order (mov_init's tag tables in stream order, then PSP's identification check):

- MJPEG in ipod, 3gp or 3g2: `Could not find tag for codec mjpeg in stream #N, codec not currently supported in
  container`. Native leaves an empty output file; EdgeFFmpeg creates none.
- PSP without exactly one video and one audio stream: `PSP mode need one video and one audio stream`.

Refused as not implemented (exit 1), before the output opens:

- PCM (`sowt`/`twos`/`lpcm`/`in24`/`fl32`): the demuxer does not reproduce `mov.c`'s uncompressed chunk
  packetization, and v1/v2 sound descriptions are not demuxed. Any other sample entry, `avc3`, MPEG-4 object types
  other than 0x20, AAC other than LC/1024, AAC with more than two channels, MOV SoundDescription v2 (rates above
  65535, e.g. 96 kHz AAC in MOV), monochrome H.264, H.264 colour descriptions, non-square sample aspect ratios
  (no tkhd width scaling or `tapt`), differing tkhd/entry/SPS dimensions, visual depth other than 24, colour
  tables, an MPEG-4 VOS `visual_object` colour description in MOV (the decoder sets the colour properties and
  `movenc.c` writes `colr` in `MODE_MOV`; the other modes of this family write no `colr` and stay byte-exact),
  a source `sdtp` on a track whose edit list drops samples (the demuxer index no longer maps 1:1 to stbl
  samples), MJPEG without a progressive `fiel` or with non-YCbCr frames, PSP MJPEG, PSP with audio before video.
- Video timescales below 10000 (`mov_init` doubles them; the copy plan keeps the source clock).
- Source properties whose output is not ported: nonzero creation times, display matrices, movie/track user data
  other than an iTunes `©too` or a QuickTime `©swr` encoder atom (replaced by `mux.c` anyway), top-level
  `meta`/`udta`, and extra trak/moov boxes.
- `-movflags` and the fragmentation options: refused for ipod, 3gp, 3g2 and psp; `-movflags` without fragmentation
  (`faststart`, ...) is refused for mov as for `mp4`. Fragmented mov (and mp4, ismv) output is
  [Fragmented MP4/MOV output](mp4-fragmented.md).

## Evidence

Native reference `.build/reference/ffmpeg` (darwin-arm64 pin, sha256 `1b86106f…`), checked through
`pinnedReference()` by every test.

`tests/differential/mov-variant.test.ts` (11 tests; every byte-exact case compares the whole-file md5 and the Native
`-c copy -f framemd5` output of both files):

- Pinned corpora: the 85 `compat/behavior-specs/mp4-demux` inputs and the 26 `compat/behavior-specs/h264` MP4
  inputs, each with and without `-fflags +bitexact`: 222 byte-exact outputs for each of mov, ipod, 3gp and 3g2
  (888); psp gives 16 byte-exact outputs and reproduces 206 Native EINVAL refusals.
- Native-generated inputs (stereo 48 kHz and 96 kHz AAC, MPEG-4 with eng/jpn AAC pairs, a same-language mono
  AAC pair, a custom handler name, H.264 + AAC, MJPEG in MOV) with `-fflags +bitexact`, `-bitexact` and no flag in
  all five modes: 81 byte-exact outputs and 21 reproduced refusals.
- Extension selection (`.mov .m4a .m4v .m4b .3gp .3g2 .psp`, 7 byte-exact), `.mp4` staying on `mp4`, and the
  `-f m4a/3gp/3g2` demuxer aliases (3 byte-exact).
- Seven refusals that open no output.
- A Native bitexact MPEG-4 + AAC file with a spliced video `sdtp` (every other sample disposable, a short table,
  no disposable entries) and one with an audio `sdtp`, in all five modes with and without `-fflags +bitexact`:
  40 byte-exact outputs (the two disposable cases carry Native's `sdtp`).
- The same file with a BT.709 VOS colour description (Native ffprobe reports bt709): MOV is refused without an
  output while Native writes `colr`; ipod, 3gp, 3g2 and psp are byte-exact (4).
- Native QuickTime sources with 100, 127, 128, 130 and 200-byte handler names in mov, ipod, 3gp and 3g2: 20
  byte-exact outputs (128+ keep the Pascal length byte).

`tests/unit/mov-variant.test.ts` (11 tests) restates the rules independently: the brand table, the 32/64-bit mdat
and co64 switches at the exact limits, `build_chunks`/stsc/stsz/stco, esds bit rates and descriptor sizes,
handler and sample-entry layouts per mode, `multichannel_as_mono`, languages, udta/PSP boxes, refusals, source
inspection (including `sdtp` replacement and the signed-char Pascal strip), `sdtp` output, the MPEG-4 colour
description check (extradata and in-band VOS) and the output transaction.

Not covered: Workers/workerd runs (not executed in this change), files above 4 GiB against Native (unit-tested
only), Linux reference evidence.

## ALAC

Encoded ALAC (`-c:a alac` from WAV) reuses this writer: `mov` and `ipod` write the ALAC sample entries of
`mov_write_audio_tag` (v1 with `wave`/`chan` in MOV, v0 with `bits_per_raw_sample` and the cookie atom otherwise), and
the added `mp4` writer mode (`MovWriterMode`, MODE_MP4 brands and `btrt`) serves that path. The stream-copy scope
above is unchanged (ALAC copy is not implemented). See [ALAC](alac.md).

## mov_text

mov_text (3GPP timed text) tracks are written by this writer: encoded from SRT/ASS/WebVTT (`-c:s mov_text`) into `mov`,
`ipod` and `mp4`, copied from MP4/MOV inputs next to the streams above, and encoded from a second text input next to
copied MP4 streams. A stream copy with a mov_text track uses the `mp4` writer mode too (`btrt` on every entry, the
"encoder" compressor name in MP4 as in MOV); 3gp, 3g2 and psp refuse mov_text. See [mov_text subtitles](mov-text.md).
