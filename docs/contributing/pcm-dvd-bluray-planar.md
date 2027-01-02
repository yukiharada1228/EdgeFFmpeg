# pcm_dvd, pcm_bluray and planar PCM

Three groups of PCM codecs from the pinned FFmpeg 9.0.2 are ported, with the container routes Native uses for them:

- **pcm_dvd** (DVD-Video LPCM, `libavcodec/pcm-dvd.c`, `pcm-dvdenc.c`): 16-bit and 24-bit encoding (20-bit decoding),
  1 to 8 channels, 48/96 kHz (the decoder also reads 44.1/32 kHz headers). Encoded into the MPEG program stream muxers
  (private stream 1 substream 0xa0) and into the per-packet listing muxers, and decoded from pcm_dvd program streams
  through a scoped port of the mpeg demuxer.
- **pcm_bluray** (Blu-ray LPCM, `libavcodec/pcm-bluray.c`, `pcm-blurayenc.c`): 16-bit and 24-bit, the ten Blu-ray
  channel layouts, 48/96/192 kHz. Encoded into the mpegts muxer (M2TS mode: stream type 0x80) and the listing muxers,
  and decoded from HDMV (M2TS) transport streams.
- **Planar PCM** (`libavcodec/pcm.c`): pcm_s8_planar, pcm_s16le_planar, pcm_s16be_planar, pcm_s24le_planar and
  pcm_s32le_planar, encoded to the per-packet listing muxers and null, and decoded as forced input decoders.

Output is byte-exact with the pinned Native reference on the scope below
(`tests/differential/pcm-dvd-bluray-planar.test.ts`). Notices: `packages/avcodec/NOTICE-PCM-DVD-BLURAY`.
pcm_lxf, pcm_sga, pcm_vidc and the 64-bit PCM codecs are not part of this work.

## Pieces

```mermaid
flowchart LR
  subgraph avcodec
    DVD[pcm-dvd.ts: geometry, encodePcmDvdFrame, PcmDvdDecoder]
    BD[pcm-bluray.ts: geometry, encodePcmBlurayFrame, decodePcmBlurayFrame]
    PL[pcm-planar.ts: deinterleavePcm, interleavePlanarPcm]
  end
  WAV[WAV / raw PCM input] --> Chain[PCM path: decode, s16/s32 chain]
  Chain --> LP[lpcm-encode-packets.ts: frame_size regrouping, padding]
  LP --> DVD & BD
  DVD --> PS[mpegps-mux.ts: LPCM sub-header, stream 0xa0]
  BD --> TS[mpegts-mux.ts: m2ts_mode, stream type 0x80]
  DVD & BD --> List[framecrc / framemd5 / framehash / md5 / hash / crc / streamhash / null]
  Chain -->|packed sibling codec| FC[framecrc.ts: per-packet channel regrouping] --> PL
  M2TS[M2TS input: HDMV program] --> TSD[mpegts-input-ts.ts: HDMV_types 0x80] --> BD --> Out[decoded PCM outputs]
  VOB[program stream input] --> PSD[mpegps-input.ts: mpeg.c scoped] --> DVD --> Out
```

## pcm_dvd

`pcmDvdEncoderGeometry` follows `pcm_dvd_encode_init`:

- s16 input encodes 16-bit samples (quant 0); s32 input encodes 24-bit samples (quant 2). The filter graph negotiates
  s16 from u8, s16, A-law and mu-law input and s32 from 24-bit, 32-bit and floating input (float input needs
  `-cpuflags 0`, as every float-to-integer conversion of the PCM path does).
- `block_align = channels * bits / 8`, `bit_rate = block_align * 8 * rate`. Above 9.8 Mbit/s init fails with
  `Too big bitrate: reduce sample rate, bitdepth or channels.` (EINVAL, exit 234), before any output.
- 16-bit: one block is one sample frame, `frame_size = 2008 / block_size`. 24-bit: a block is one group of four samples
  for 1, 2 and 4 channels, two groups for 8 and four sample frames otherwise; `frame_size` is `2008 / block_size`
  rounded up to a whole block.
- The 3-byte header is `0x0c`, `quant << 6 | freq << 4 | (channels - 1)`, `0x80`.

`encodePcmDvdFrame` writes big-endian 16-bit samples, or per group the four high 16-bit words followed by the four low
bytes (two and two for mono). A frame keeps only its whole blocks. A 24-bit last frame with no whole block is the
bare header: the encoder's `do/while` runs with `blocks == 0`, and every write lands outside the empty
`PutByteContext`, so the pinned build emits 3 bytes.

The encoder has `AV_CODEC_CAP_SMALL_LAST_FRAME`: the last frame is sent as is, without padding.

`PcmDvdDecoder` ports `pcm_dvd_decode_frame`: the header is parsed again only when it changes (frame number bits
ignored), bytes that do not complete a block are kept and prepended to the next packet's samples, and a header or
block size change discards them (with the `block_size has changed` warning). A packet without a whole block fails
like `ff_get_buffer` with no samples. 28-bit headers are `AVERROR_INVALIDDATA`.

### Program stream muxing

`mpeg_mux_init`'s PCM_DVD branch in `mpegps-mux.ts`: stream id 0xa0 upward, the LPCM header from the stream's rate
(48/96/44.1/32 kHz, else `Unsupported sample rate.`, EINVAL), bits per coded sample and channels, and
`lpcm_align = channels * bits / 8`. `flush_packet` already carried the LPCM sub-header (`0xa0`, `7`, `0x0004`, the
three header bytes) and the `payload_size % lpcm_align` stuffing. `mpeg_mux_write_packet` drops the encoder's own 3
header bytes (`Invalid packet size` below 3). The MPEG-1 muxers (mpeg, vcd) log the "not widely supported" warning.
The mux rate estimate reads `codecpar->bit_rate`.

`mpegps-audio.ts` routes WAV input (pcm_s16le, pcm_s24le, pcm_s32le) with `-c:a pcm_dvd` into mpeg, vcd, vob, svcd and
dvd, with `-packetsize`, `-muxrate` and `-preload`, and beside MPEG-1/2 video encoded from rawvideo
(`mpeg-video-output.ts`).

### Program stream demuxing and decoding

`mpegps-input.ts` ports `libavformat/mpeg.c` for this use:

- `mpegps_probe`, and the IMKH/Sofdec signatures of `mpegps_read_header` (both refused).
- `find_next_start_code` within `MAX_SYNC_SIZE`; pack, system and padding packets; the program stream map parser
  (a map is refused).
- Private stream 2 with the Sofdec and DVD PCI/DSI detection: DVD navigation packets become a `dvd_nav_packet` data
  stream.
- MPEG-1 and MPEG-2 PES headers: stuffing, P-STD, PTS/DTS, PES extensions and extension-2 stream ids.
- The private stream 1 substream byte (with the raw AC-3 test), the three sub-header bytes `mpegps_read_packet`
  skips, and its pcm_dvd/MLP test on the third LPCM header byte. Packets keep the 3-byte LPCM header.

`mpegps-pcm-dvd.ts` is the CLI route. It takes `-f mpeg`, or an undeclared `.vob`/`.mpg`/`.mpeg`/`.dvd`/`.svcd`/`.vcd`/
`.ps`/`.m2p` input that `mpegps_probe` claims through `av_probe_input_buffer`'s window (2 KiB doubling; above
`AVPROBE_SCORE_RETRY`, or above 0 once the window holds the whole file or reaches 1 MiB). The output is raw PCM, WAV,
AIFF, AU, framecrc or framemd5:

- The stream's first pts is `start_time`; the CLI's `ts_offset` is `-start_time` through `AV_TIME_BASE`.
- A PES packet without a PTS (the last one, whose samples belong to an encoder packet started earlier) gets
  `compute_pkt_fields`' `cur_dts`: `av_add_stable` of the previous pts and its PCM_DVD duration,
  `2 * ((size - 3) / ((bps * 2 / 8) * channels))` samples. The first packet is read before the decoder sets
  `bits_per_coded_sample`, so it leaves `cur_dts` unset.
- Each packet is decoded into one frame (with the leftover bytes of the previous one). For framecrc and framemd5 the
  frame timestamps go through `audio_ts_process` (`AudioFrameClock`): the PES PTS marks the first encoder packet that
  starts in it, so the listing shows Native's gaps. Other outputs take the samples in order.
- WAV codecs other than `WAVE_FORMAT_PCM` (`pcm_f32le`, `pcm_f64le`, `pcm_alaw`, `pcm_mulaw`) write a fact chunk, and
  `wavenc.c` takes its count from the packet timestamps: `maxpts - minpts + last_duration`, with `maxpts` starting at 0.
  The first pass runs the same `audio_ts_process` clock over the PES timestamps and hands that count to the WAV muxer,
  so the PTS gaps show there too (48420 for one second of 48 kHz stereo s16, not 48000). The data chunk is unchanged.

A first pass finds the refusals, the largest frame and the fact count before any output. Refused: other elementary streams (video,
MPEG audio, AC-3, DTS, MLP, subtitles), several pcm_dvd substreams, a header change or decoder warning, `-af`, `-ar`,
`-ac`, time selection and stream copy.

## pcm_bluray

`pcmBlurayEncoderGeometry` follows `pcm_bluray_encode_init`: s16 gives 16-bit samples and `frame_size` 240, s32 gives
24-bit samples and 360. The header word is `((layout_code << 4 | freq) << 8) | quant << 6`.

`encodePcmBlurayFrame` writes the payload size and the header word, then each sample frame in the Blu-ray order
(5.1: L R C LS RS LFE; 7.0 and 7.1 remapped as in the encoder), with a zero pad channel for odd channel counts. The
24-bit 7.1 branch writes the low 24 bits of each s32 sample without the `>> 8` the other branches apply. This is kept:
the decoder reads those bytes shifted back, so a 24-bit 7.1 round trip does not give the input back, as natively.

The encoder has no `AV_CODEC_CAP_SMALL_LAST_FRAME`: `encode.c` pads the last frame with silence, the packet keeps the
unpadded duration and carries `AV_PKT_DATA_SKIP_SAMPLES` with the padding count (framecrc prints `S=1, Skip Samples`).

`decodePcmBlurayFrame` ports `pcm_bluray_decode_frame` and `pcm_bluray_parse_header` with its error texts.

### Layouts

Both encoders list fixed channel layouts. For a layout they do not list, Native's graph inserts a rematrix. The one
case ported is a back pair where the encoder lists the side pair: 5.1 becomes 5.1(side), 5.0 becomes 5.0(side) and quad
becomes quad(side). `swr_build_matrix` maps each back channel onto the side channel with coefficient 1, so samples are
unchanged; this was verified against the reference for s16 and 24-bit input. A 32-bit or float source could round in
that rematrix, so it is refused. Other layouts, other rates and unlaid channels are refused before any output.

### Transport stream muxing

`pcm-bluray-encode.ts` routes WAV input with `-c:a pcm_bluray` into the mpegts muxer. `m2ts_mode` follows `mpegts_init`:
on for a `.m2ts` name, or `-mpegts_m2ts_mode 1`/`0`. The option value goes through `set_string_bool`: `auto` is matched
case-sensitively (`AUTO` fails), the `true,y,yes,enable,enabled,on` and `false,n,no,disable,disabled,off` lists
case-insensitively, anything else must be a complete base-10 `strtol` (leading blanks and a sign allowed, an empty value
is 0) whose `long` result is stored in an `int`. A value outside -1..1 fails with Native's `Unable to parse
"mpegts_m2ts_mode" option value "..." as boolean` and exit 234, before any output. In `mpegts-mux.ts`, M2TS mode adds:

- 192-byte packets. Each packet is preceded by `get_pcr() % 0x3fffffff` as a big-endian word; with the VBR mux rate of 1,
  `get_pcr` is `(total_size + 11) * 8 * 27 MHz + first_pcr`.
- PMT PID 0x0100, elementary PIDs 0x1011 (video) and 0x1100 upward (audio).
- The HDMV registration descriptor and the `hdmv_copy_control_descriptor` in the PMT program info.
- `get_m2ts_stream_type`: pcm_bluray is stream type 0x80.
- Every pcm_bluray packet is its own PES packet (private stream 1), bypassing the audio payload grouping.
- `mpegts_write_flush` pads with null packets to the next multiple of 32 packets, or 32 more when already aligned.

Outside M2TS mode, pcm_bluray is written as private data (stream type 0x06) with Native's warning, and grouped like
other audio. The PCR period falls back to 512 samples (`frame size not set`): `av_get_audio_frame_duration2(par, 0)` is 0
for pcm_bluray.

### Decoding

`mpegts-input-ts.ts` maps stream type 0x80 of an HDMV/HDPR program to pcm_bluray audio (`HDMV_types`). The stream is not
analysed by the ported `find_stream_info`. `mpegts-input-cli.ts` decodes it packet by packet: one PES packet is one
frame, and the frames follow each other from sample 0, as the MP3 route's frames do. The output is raw PCM, WAV, AIFF,
AU, framecrc or framemd5, with conversions to the other PCM codecs. Header changes, trailing partial sample frames,
`-af`, `-ar`, `-ac`, time selection and stream copy are refused.

AIFF output of more than two channels (from either decoder, or from WAV) writes a CHAN chunk. The shared AIFF writer
follows `ff_mov_write_chan`: the isom.c `mov_channel_layout` tag when the mask is listed (5.1 and 5.1(side) give
`kCAFChannelLayoutTag_MPEG_5_1_A`, 0x00790006; 7.1 gives 0x00800008), otherwise `kCAFChannelLayoutTag_UseChannelBitmap`
with the mask. Before this fix it always wrote the bitmap form, so multichannel AIFF differed from Native.

## Planar PCM

A planar codec packet holds every sample of channel 0, then channel 1 and so on. Each sample uses the byte format of
the packed codec of the same name (pcm_s8, pcm_s16le, pcm_s16be, pcm_s24le, pcm_s32le). The encoders take the planar
form of the packed encoder's sample format (u8p, s16p, s32p). Conversion into that format is exact, so the PCM path
runs as for the packed sibling:

- `framecrc.ts` regroups each Native packet of the packed chain by channel (`deinterleavePcm`) before hashing it.
- It prints `#codec_id 0: pcm_*_planar`.

framecrc, framemd5, framehash and null accept the planar codecs, with time selection, `-frames` and sample format
conversion. md5, hash, crc and streamhash refuse them as not implemented (they receive I/O-sized chunks, not Native
packets). Every other muxer refuses them too, as Native does: WAV exit 178, AU and AIFF 234, FLV 178, and so on.
`-af`, `-ar` and `-ac` are refused.

`-c:a pcm_*_planar` as an input option replaces the demuxer's codec, as `choose_decoder` does. The WAV or raw PCM
packets, read at the demuxer's Native packet span, are decoded as planar (`interleavePlanarPcm`, with
`pcm_decode_frame`'s truncation to whole sample frames) and continue as the packed sibling. The input's sample size
must match the planar codec's. Time selection, filters, conversions and stream copy are refused with a forced
decoder.

## Evidence

`tests/differential/pcm-dvd-bluray-planar.test.ts` runs against the pinned darwin-arm64 reference:

- 141 planar listings (5 codecs × 3 layouts × 3 lengths × framecrc/framemd5/framehash, plus seeks, frame limits,
  conversions and raw input under a 4 KiB buffer budget), and null.
- 26 forced planar decodes.
- 124 pcm_dvd and pcm_bluray listings: five source formats, three layouts and three lengths, the Blu-ray layout table,
  the back-to-side relabelling, 96/192 kHz, float input and the whole-stream hashes.
- 38 program streams: five muxers × six layouts, depths and rates, named outputs, muxer options, and MPEG-2 video beside
  pcm_dvd. Also the bit-rate ceiling (exit 234) and 4 refusals.
- 76 decodes of Native-muxed vob/dvd/mpeg/svcd/vcd files (seven layout, depth, rate and length cases, 8 KiB packets)
  to framemd5, framecrc, WAV, AIFF, raw and converted PCM, and 3 refusals.
- 17 WAV fact-chunk decodes of Native-muxed vob/dvd/mpeg files (stereo and 5.1, 16/24-bit, 48/96 kHz, 8 KiB packets) to
  `pcm_f32le`, `pcm_f64le`, `pcm_alaw` and `pcm_mulaw`.
- 11 multichannel AIFF outputs (3.0 to 7.1 from WAV, 5.1 from a vob, 5.1/5.1(side)/7.1 from M2TS).
- 11 `-mpegts_m2ts_mode` spellings Native accepts and 9 it fails with exit 234, and 3 refusals naming the pcm_dvd or MP2
  program stream route.
- 65 transport-stream cases:
  - 27 transport streams (TS and M2TS over 11 layout, depth and rate cases, and `-mpegts_m2ts_mode`).
  - 38 decodes of Native-muxed M2TS files to framecrc, framemd5, WAV, AIFF and raw PCM, with conversions.
  - 3 refusals.
- Refusal checks and 6 Node CLI launcher runs.

`tests/unit/pcm-dvd-bluray-planar.test.ts` checks the codecs against independent restatements of the LPCM layouts, the
channel tables and the planar byte order. It also checks round trips, block reassembly, header parsing and errors,
the frame_size regrouping and padding, the LPCM program stream sub-header, the M2TS packet structure, `mpegps_probe`
scores and the demuxed LPCM substream of vob, dvd and mpeg files.
