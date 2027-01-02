# EdgeFFmpeg

TypeScript / WebAssembly media processing for Cloudflare Workers, targeting the behavior of a pinned FFmpeg reference build.

This repository is in early development. A partial raw-PCM/WAV/AIFF/AU path supports copy, sample-format conversion, mono/stereo remix and scoped time selection on Node and local workerd/R2. Default PCM/G.711 sample-rate conversion is partial. A first finite rawvideo path supports declared 8-bit packed/planar layouts, copy/rawvideo encoding, scoped time selection, RGB/YUV component packing, default RGB/YUV/gray color conversion, bicubic chroma resampling, explicit-profile subsampled YUV-to-RGB, gray/YUV/RGB output-size resizing with supported fused format conversion, bounded null/scale/format/hflip/vflip/transpose/split/nullsink/hstack/vstack video graphs with candidate-list output negotiation and framecrc. General compressed codecs, general filters and distributed execution remain unimplemented. No FFmpeg runtime dependency is introduced by the library packages; native FFmpeg is used only for development conformance testing.

A scoped [MP4 packet-copy path](docs/contributing/mp4-mux.md) adds bounded
nonfragmented video/audio packet reading, metadata-only planning, transactional
muxing and one-input/output CLI streamcopy with Native-tested selection and R2
publication recovery. Scoped video edit lists include leading delays, repeated
intervals and zero-packet streams. Opt-in [H264 decoding](docs/codecs/h264.md)
connects MP4 to rawvideo/framecrc through the trusted Wasm module. General
compressed decoding/encoding and MP4 semantics remain unfinished. A scoped
[HLS muxer](docs/contributing/hls-muxer.md) stream-copies MP4 H.264/AAC into a
playlist and MPEG-TS segments, byte-exact with the Native reference. The scoped
[segment muxers](docs/contributing/segment-muxer.md) split MP4, MPEG-TS and MP3
stream copies into MPEG-TS segments with flat/CSV/m3u8/ffconcat lists. [Fragmented MP4/MOV
output](docs/contributing/mp4-fragmented.md) (`-movflags frag_keyframe`, `empty_moov`,
`default_base_moof`, `-frag_duration`, ...) and the `ismv` muxer stream-copy
H.264/MPEG-4/AAC byte-exact with the Native reference. The scoped [DASH
muxer](docs/contributing/dash-muxer.md) stream-copies MP4 H.264/MPEG-4/AAC into a
static MPD with fragmented MP4 init and media segments, byte-exact with the
Native reference.

An explicit [timed video backend](docs/contributing/timed-video-backend.md) adds
bounded actor execution, crop/aspect handling, frame scale expressions and
neighbor/bilinear/area interpolation, with public R2 event spooling. These remain
scoped partial implementations; full resource, production runtime and distributed
recovery support is unfinished.

The public FLAC APIs now expose bounded packet parsing and `openFlacDemux`,
which combines STREAMINFO, ordered comments, chapters, provisional channel
layouts and encoded attached pictures with backpressured packet chunks.
Default sample timestamps and legacy picture continuation have scoped Native
comparisons. A bounded libFLAC Wasm decoder and CLI routes now produce PCM,
WAV, AIFF, AU and framecrc; packet copy to framecrc is also available. The Node launcher
accepts `--flac-wasm .build/codecs/flac/edge-flac.wasm` before `--` and verifies
the pinned module. Build instructions are in [the codec recipe](tools/codecs/flac/README.md).
All decoded CLI outputs now use bounded sequential count/encode passes based
on the actual selected samples, including known and unknown nominal totals.
Scoped [negative output seeking and recording time](docs/contributing/flac-output-seek.md), mono/stereo remix, finite audio filters and scalar
rate conversion now use the public backend; scalar-sensitive conversions require
`-cpuflags 0`. Time selection can be combined with `anull` and constant `volume`
and scoped scalar output-rate conversion. Input duration is applied before FIR,
output time selection after FIR; see [timed-rate evidence](compat/behavior-specs/flac-timed-rate/README.md)
and [timed-filter evidence](compat/behavior-specs/flac-timed-filters/README.md).
Time selection also supports singleton `aformat=sample_fmts=…` at unchanged rates;
see [format-conversion evidence](compat/behavior-specs/flac-timed-aformat/README.md). Native-FLAC packet-copy output supports bounded comments and padding
without loading a decoder. Scoped input/output `-t` and `-to` limits now retain
whole compressed packets, following Native microsecond timestamp rounding; see
[copy-duration evidence](compat/behavior-specs/flac-copy-duration/README.md). See the [combined evidence and explicit gaps](compat/behavior-specs/flac-max-combined/README.md).
Scoped [decoded FLAC input seeking](docs/contributing/flac-input-seek.md) now
connects Native byte selection, accurate trimming and time/filter processing.
[FLAC compressed-copy seeking](docs/contributing/flac-copy-seek.md) now preserves
whole packets and composes input/output recording limits without a decoder.
Scoped [copy timestamp preservation](docs/contributing/flac-copy-timestamps.md)
now retains the original format origin through seeking and recording limits.
Scoped [decoded timestamp preservation](docs/contributing/flac-decode-timestamps.md)
now uses the same original format clock for accurate sample selection and
time/filter processing. [Retained terminal packet decoding](docs/contributing/flac-final-packet.md)
now uses actual sample counts and reconciles coded positions with the parsed
clock. General AVIO/error-policy parity, malformed-input parity,
picture/chapter preservation, arbitrary filter/rate scheduling and FLAC encoding
remain unfinished. See the
[development status](docs/contributing/development-status.md) for scoped evidence
and changes made after the historical full validation below.

[Opus audio](docs/contributing/opus.md) in Ogg (`.opus`), Matroska and WebM files is now decoded by a TypeScript
port of the native `opus` decoder (dec.c with the SILK, CELT and hybrid paths, the range decoder, the av_tx 15xM inverse
MDCT over the AArch64 NEON FFT codelets, the NEON postfilter/deemphasis and the SILK 8/12/16 kHz resampler through the
swresample port). Mono, stereo and multistream (mapping family 1, up to eight channels) streams decode byte-exact to
WAV/AIFF/AU/raw PCM/framecrc/framemd5 with Native's pre-skip, end trimming, drain and timestamps, as do all RFC
6716/8251 test vectors; mapping families 2 and 255, time selection and filters after decoding are refused.

[Vorbis audio](docs/contributing/vorbis.md) in Ogg, Matroska and WebM files is now decoded by a TypeScript
port of the native `vorbis` decoder (vorbisdec.c with the av_tx inverse MDCT over the AArch64 NEON FFT codelets and
the NEON coupling and windowing kernels the darwin-arm64 reference selects). Mono to 7.1, blocksizes 64-8192, floor 1
and residue types 0/1/2 decode byte-exact to WAV/AIFF/AU/raw PCM/framecrc/framemd5, with Native's skip, trimming and
timestamps; floor 0 streams, time selection and filters after decoding are refused.

[ALAC (Apple Lossless)](docs/contributing/alac.md) is encoded from pcm_s16le/pcm_s24le WAV input
(`-c:a alac`, every `compression_level` and prediction-order range) into m4a, mp4, mov, Matroska and
framecrc/framemd5 outputs, and decoded from MP4/MOV and Matroska to PCM outputs, by TypeScript ports of
alacenc.c and alac.c, byte-exact with native for mono to 7.1(wide) 16- and 24-bit audio.

[AAC-LC audio](docs/contributing/aac.md) in MP4/MOV, Matroska and raw ADTS files is now
decoded by a TypeScript port of the float `aac` decoder (aacdec.c with the av_tx inverse
MDCT over the AArch64 NEON split-radix FFT and the NEON windowing kernels the darwin-arm64
reference selects). Mono to 7.1 and PCE layouts at 8-96 kHz, short windows, M/S, intensity
stereo, PNS and TNS decode byte-exact to WAV/AIFF/AU/raw PCM/framecrc/framemd5; HE-AAC (SBR/PS),
other object types, MPEG-TS AAC, filters and time selection after decoding are refused.

[JPEG input](docs/contributing/mjpeg.md) is now decoded by a TypeScript port of the
baseline sequential Huffman subset of mjpegdec.c with both simple IDCTs (C and the
AArch64 NEON routine the darwin-arm64 reference selects), through `jpeg_pipe`,
`image2pipe -c:v mjpeg` and the probed single `.jpg` file. Gray and yuvj
420/422/444/440/411 pictures, restart intervals and the JFIF aspect ratio decode
byte-exact to rawvideo/framecrc/framemd5, also through `-vf`, `-s` and `-pix_fmt`;
progressive, arithmetic, lossless, CMYK, EXIF-rotated inputs and other encoders
are refused.

[JPEG output](docs/contributing/mjpeg-encoder.md) (`.jpg`/`.jpeg`, image2pipe and
`-f mjpeg`) comes from a TypeScript port of the MJPEG encoder at a fixed `-q:v`.
It uses optimal or Annex K Huffman tables and the NEON or `jfdctint` forward DCT.
Input is declared rawvideo yuv420p/422p/444p/yuvj* or decoded JPEG (with scale
thumbnails), and the output is byte-exact with the pinned reference. Rate control
without `-q:v`, slice threading and other muxers are refused.

[Matroska input](docs/contributing/matroska-demux.md) is now demuxed by a TypeScript
port of matroskadec.c for H.264, PCM, FLAC and rawvideo tracks: `-c copy` framecrc/framemd5
listings, PCM/FLAC/rawvideo/H.264 decodes and ffprobe fields of audio files are byte-exact
with the pinned reference; WebM codecs, compression, encryption and subtitles are refused.

[MPEG-TS input](docs/contributing/mpegts.md) is now demuxed by a TypeScript port
of the mpegts demuxer and the libavformat timing layer above it, for H.264 and
MPEG audio streams. Stream copy to framecrc/framemd5, H.264 decoding (OpenH264
module), MP3 decoding and ffprobe stream/format text match native byte for
byte on the current darwin-arm64 host, including M2TS/FEC framing and the
33-bit wrap. Seeking, other codecs, scrambled and multi-program inputs remain
refused.

[Raw H.264 output](docs/contributing/h264-raw-muxer.md) (`-f h264`, `.h264`/`.264`)
is written by a port of the raw `h264` muxer for stream copy, with the
`h264_mp4toannexb` bitstream filter auto-inserted for AVCC input (MP4/MOV,
Matroska) and MPEG-TS Annex B input passed through. Files are byte-identical to
the pinned reference. Encoding and time selection are refused.

[Raw HEVC input and output](docs/contributing/hevc-raw.md) (`-f hevc`,
`.hevc`/`.h265`/`.265`) are ports of the raw `hevc` demuxer with the hevc parser
and of the raw `hevc` muxer with `hevc_mp4toannexb`. Raw HEVC is copied to
framecrc/framemd5, hevc, mp4 (`hev1` with `ff_isom_write_hvcc`), matroska and
mpegts, MP4 and Matroska HEVC is copied to hevc, and ffprobe reads raw HEVC, all
byte-identical to the pinned reference. HEVC is copy-only: commands that need
decoding (which the pinned reference completes) are refused as not implemented.

[Text subtitles](docs/contributing/subtitles.md) (`.srt`, `.ass`/`.ssa`, [WebVTT](docs/contributing/webvtt.md) `.vtt`, [MicroDVD, MPL2 and LRC](docs/contributing/microdvd-mpl2-lrc.md) `.sub`/`.txt`/`.lrc`, and [SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub and AQTitle](docs/contributing/legacy-text-subtitles.md) `.smi`/`.sub`/`.txt`/`.rt`/`.jss`/`.stl`/`.pjs`/`.aqt`) are
demuxed, decoded, encoded and muxed by ports of the srt/ass demuxers and muxers,
the subrip and ass decoders and the subrip, text and ass encoders: SRT to ASS, ASS
to SRT, SRT to SRT, stream copy, `-map 0:s`, input and output `-ss`/`-t`/`-to`,
`-itsoffset`, framecrc/framemd5 of subtitle packets and ffprobe
`-show_streams`/`-show_format`/`-show_packets`. Files are byte-identical to the
pinned reference. [mov_text](docs/contributing/mov-text.md) (3GPP timed text) is encoded
into mp4/mov/ipod (`-c:s mov_text`), decoded from MP4/MOV tracks to SRT/ASS/WebVTT,
copied between MP4/MOV files next to video and audio, and muxed from a second text
input next to copied MP4 streams. Subtitles in Matroska/MPEG-TS, burn-in (libass) and
`-sub_charenc` recoding (no iconv) are refused or fail like Native.

[WebM output](docs/contributing/webm-mux.md) (`-f webm`, `.webm`) is the WebM mode of the
matroskaenc.c port. It writes Opus/Vorbis stream copies from Ogg, WebVTT/SRT/ASS subtitles
and VP8/VP9/Opus stream copies from Matroska/WebM, byte-identical to the pinned reference with
`-bitexact`. Codecs outside WebM fail with Native's message and status.

[Ogg input and output](docs/contributing/ogg.md) (`-f ogg`, `.ogg`/`.oga`/`.opus`)
are ports of the ogg demuxer (FLAC, Vorbis and Opus streams, with the skeleton
skipped) and the ogg/oga/opus muxers: stream copy between Ogg files, from FLAC
files and (FLAC) into Matroska, framecrc/framemd5 listings, ffprobe
`-show_format`/`-show_streams`/`-show_packets`, FLAC decoding, and FLAC encoding
from WAV or raw PCM into Ogg. Files are byte-identical to the pinned reference.
Vorbis/Opus decoding and encoding, chained or multiplexed streams and other Ogg
codecs are refused.

[FLV input and output](docs/contributing/flv.md) (`-f flv`, `.flv`) are ports of
the classic flv muxer and demuxer: stream copy of H.264, AAC, MP3 and
`pcm_s16le`/`pcm_u8` from MP4/MOV, MP3, FLV and WAV/raw PCM inputs (with the
onMetaData tag and its duration/filesize backfill), FLV framecrc/framemd5
listings, FLV remuxes and AAC/MP3 decoding of FLV audio to PCM outputs. Files
are byte-identical to the pinned reference. Enhanced FLV (HEVC/AV1/VP9 and other
FourCC codecs), flv1/VP6 video, encoding, live RTMP and MP4 output of FLV input
are refused.

[The ffmetadata muxer and demuxer](docs/contributing/ffmetadata.md) (`-f ffmetadata`) are
ports of ffmetaenc.c and ffmetadec.c with the CLI's `-map_metadata`, `-map_chapters` and
`-metadata` semantics: `-i in.mp4|mkv|mp3|flac|ogg -f ffmetadata out.txt` writes the global,
stream and chapter metadata of the existing demuxers, and an ffmetadata file feeds the
metadata of MP4 to Matroska stream copy. Output is byte-identical to the pinned reference.
Metadata the demuxers cannot read exactly (custom iTunes items, Matroska chapters) and
chapter writing by the Matroska and MP4 muxers are refused.

[The concat demuxer](docs/contributing/concat-demuxer.md) (`-f concat`) is a port of
concatdec.c for ffconcat scripts of PCM WAV files: the whole script grammar the port
covers (`file` quoting, `duration`, `inpoint`, `outpoint`, packet metadata, streams,
chapters), `-safe`, `-segment_time_metadata`, the timestamp offsets, trimming and
Native's failures, with stream copy or PCM decoding into WAV, W64, AIFF, AU, raw PCM
and the framecrc/framemd5/hash outputs. Output is byte-identical to the pinned
reference. Other inner formats, nested scripts and the `concat:` protocol are refused.

[MPEG-TS output](docs/contributing/mpegts-muxer.md) (`-f mpegts`, `.ts`) is written
by a port of the mpegts muxer with its default options, for stream copy of H.264
(with the auto-inserted `h264_mp4toannexb`), AAC (wrapped in ADTS) and MPEG audio
from MP4/MOV, MP3/MP2 and MPEG-TS inputs. Files are byte-identical to the pinned
reference. M2TS, muxer options and encoding are refused.

[MP3 input](docs/contributing/mp3.md) is now demuxed and decoded by TypeScript
ports of the mp3 demuxer and the Layer III `mp3float` (default) and `mp3`
decoders. Native comparisons on the current darwin-arm64 host are byte-exact
for decoder output, ffprobe fields and packets, and the WAV/raw/AIFF/AU/framecrc
CLI outputs. Seeking, time selection and filters remain refused. Layer I and
Layer II input ([MP1/MP2](docs/contributing/mp2.md)) decodes through the same
template port. By default it uses the fixed `mp1`/`mp2` decoders, as the
reference CLI does, and `mp1float`/`mp2float` on request. `-c copy` writes
framecrc/framemd5 for every layer. All of these are byte-exact with native on
28 fixtures.
The [mp2 and mp2fixed encoders](docs/contributing/mp2-encoder.md) port
mpegaudioenc.c for PCM input and write the raw mp2 muxer (`-f mp2`, `.mp2`/`.m2a`/`.mpa`),
WAV and frame/hash listings byte-exact with native for every sample rate,
channel count and Layer II bit rate.
The [ac3 and ac3_fixed encoders](docs/contributing/ac3-encoder.md) port ac3enc.c
(the float profile with the NEON FFT and fused multiply-adds Native arm64 runs, and the
int32 profile) for WAV input and write raw `.ac3`, Matroska, MP4/MOV/M4A and MPEG-TS
byte-exact with native for every accepted channel layout, sample rate and AC-3 bit rate.
The [eac3 encoder](docs/contributing/eac3-encoder.md) adds eac3enc.c on that port (independent
substream 0, 1/2/3/6 blocks per frame, the frame exponent strategy) and writes raw `.eac3`,
Matroska and MP4 (`dec3`) byte-exact with native at any accepted bit rate.
The [DTS core decoder and the raw dts demuxer/muxer](docs/contributing/dts.md) port
dcadec.c/dca_core.c (float path with the NEON synthesis filter Native arm64 runs, fixed-point
path under `-bitexact`) and dtsdec.c/dca_parser.c, and decode raw `.dts` (16-bit and 14-bit,
big- and little-endian) and Matroska DTS to PCM, WAV and frame hashes and copy it to `.dts`
byte-exact with native.
The [mpeg1video and mpeg2video encoders](docs/contributing/mpeg12-video-encoder.md) port
mpeg12enc.c and the mpegvideo encoder core (EPZS motion estimation, B-frames, the one-pass
rate control and slice contexts) for lavfi video sources and rawvideo input, and write raw
`.m1v`/`.m2v`, MPEG-TS and Matroska byte-exact with native for 4:2:0 progressive video.
The [mpeg4 (MPEG-4 Part 2) encoder](docs/contributing/mpeg4-video-encoder.md) ports
mpeg4videoenc.c on the same core (I/P VOPs, DC/AC prediction, unrestricted vectors,
flip-flop rounding, resync markers per slice) and writes raw m4v, AVI, MP4/MOV/ipod and
Matroska byte-exact with native, also as the default video codec of those muxers.
The [h263 (baseline H.263) encoder](docs/contributing/h263-video-encoder.md) subclasses
that core for the five standard picture sizes (restricted vectors, the FLC intra DC, the
H.263 run-level escape) and writes raw `.h263`, `.3gp`/`.3g2` and MOV byte-exact with native.
The [h263 and flv (Sorenson Spark) decoders and the flv encoder](docs/contributing/h263-flv-video.md)
extend the mpeg4 decoder and the h263 encoder: baseline H.263 (raw `.h263`, probed or `-f h263`)
and FLV1 video in FLV files decode to rawvideo, framecrc and framemd5, and lavfi or rawvideo
input encodes to `.flv` (the flv muxer's default codec), byte-exact with native.
The [MPEG program stream muxers](docs/contributing/mpegps-muxer.md) (`mpeg`, `vob`, `dvd`,
`svcd`, `vcd`) port mpegenc.c and write `.mpg`/`.vob`/`.dvd` byte-exact with native for
encoded MPEG-1/2 video (alone or with mp2 audio from a WAV input), mp2 and AC-3 encodes of
WAV input and `-c copy` from MPEG-TS and MP2/MP3 files; the program stream demuxer is not
ported.
The [mpeg1video and mpeg2video decoders](docs/contributing/mpeg12-video-decoder.md) port
mpeg12dec.c and the mpegvideo decoding core for 4:2:0 frame pictures, and decode raw
`.m1v`/`.m2v` (the mpegvideo demuxer), MPEG-TS and Matroska input to rawvideo, framecrc and
framemd5 byte-exact with native.
The [mpeg4 (MPEG-4 Part 2) decoder and the m4v demuxer](docs/contributing/mpeg4-video-decoder.md)
port mpeg4videodec.c with the H.263/mpegvideo decoding core (I/P/B-VOPs, 4MV, MPEG
quantisation, packed B-frames, the Xvid IDCT) and decode raw m4v and MPEG-4 in AVI, MOV/MP4
and Matroska to rawvideo, framecrc and framemd5 byte-exact with native.
The [dvvideo decoder and the raw DV demuxer](docs/contributing/dv.md) port dvdec.c, dv.c,
dv_profile.c and the 2-4-8 IDCT for every DV profile (DV25 NTSC 4:1:1 and PAL 4:2:0,
DVCPRO25, DVCPRO50 and DVCPRO HD) and libavformat/dv.c with the embedded 16-bit and 12-bit
PCM audio, and decode `.dv` files to rawvideo, framecrc and framemd5 byte-exact with native.
The [dvvideo encoder and the raw DV muxer](docs/contributing/dv-encoder-muxer.md) port dvenc.c
(DCT mode choice, class and quantiser search, the three-pass AC spill) and libavformat/dvenc.c,
and encode declared rawvideo in the PAL DV25 4:2:0 and DVCPRO50 4:2:2 profiles, with
interleaved pcm_s16le audio, to `.dv`, framemd5, framecrc and raw packets byte-exact with native.
The [VP8 decoder and the IVF demuxer/muxer](docs/contributing/vp8-decoder-ivf.md) port vp8.c,
vp8dsp.c (with the arm64 NEON IDCT lane arithmetic) and ivfdec.c/ivfenc.c, decode IVF and
WebM/Matroska VP8 to rawvideo, framecrc and framemd5, and stream-copy VP8/VP9 into `.ivf`
byte-exact with native.
The [ProRes decoder](docs/contributing/prores-decoder.md) ports proresdec.c and the C ProRes
transform (proresdsp.c, simple_idct_template.c) and decodes MOV ProRes 422 Proxy/LT/Standard/HQ
and 4444/XQ (progressive and interlaced, no alpha) to rawvideo, framecrc and framemd5
byte-exact with native.
The [WebP still-image decoder and the webp_pipe demuxer](docs/contributing/webp-decoder.md) port
webp.c (VP8 lossy through the VP8 decoder, VP8X with raw or VP8L-compressed ALPH, full VP8L
lossless decoding), webp_parser.c and img2dec.c's webp_pipe, and decode probed `.webp` files,
pipes and image2 sequences to rawvideo, framecrc and framemd5 byte-exact with native.
The [TIFF decoder, encoder and tiff_pipe demuxer](docs/contributing/tiff.md) port tiff.c
(baseline little/big-endian strips, raw, PackBits and LZW, predictor 2, palettes, grey, RGB, alpha,
16-bit and planar layouts), tiffenc.c (packbits/raw/lzw) and img2dec.c's tiff_pipe: probed `.tif`
files, pipes and image2 sequences decode to rawvideo, framecrc and framemd5, and rawvideo encodes to
`.tif` files, sequences, image2pipe and frame listings, byte-exact with native.
The [Targa, SGI, Sun Raster and PCX codecs](docs/contributing/image-codecs.md) port targa.c,
sgidec.c, sunrast.c and pcx.c with their encoders (RLE and verbatim) and img2dec.c's sgi_pipe,
sunrast_pipe and pcx_pipe: probed and declared pipes, `.tga` files and image2 sequences decode to
rawvideo, framecrc and framemd5, and rawvideo encodes to image files, sequences, image2pipe and
frame listings, byte-exact with native.
The [DPX decoder, encoder and dpx_pipe demuxer](docs/contributing/dpx.md) port dpx.c, dpxenc.c and
img2dec.c's dpx_pipe for gray, rgb24, rgba, abgr and 10-bit packed RGB (gbrp10le, methods A and B,
both byte orders): probed and declared pipes and `.dpx` sequences decode to rawvideo, framecrc and
framemd5, and rawvideo encodes to `.dpx` files, sequences, image2pipe and frame listings,
byte-exact with native; 12/16-bit, YUV and float pictures are refused.

An [IMA WAV ADPCM decoder API](docs/contributing/ima-wav.md) now supports bounded
mono/stereo blocks with 2–5-bit codes, owned planar PCM and Native-tested byte
consumption. Finite WAV input now connects to bounded PCM/WAV/AIFF/AU/framecrc
CLI output, including scoped seek/time selection and transactional publication.
A finite [filter/rate/channel subset](docs/contributing/audio-remix-rate-order.md)
is connected with Native-tested operation ordering. The non-trellis
[adpcm_ima_wav encoder](docs/contributing/adpcm-ima-wav-encoder.md) writes WAV and
frame/hash listings byte-exact with Native on its scope, and
[adpcm_ms](docs/contributing/adpcm-ms.md) encodes and decodes mono/stereo WAV the same
way, as do [adpcm_ima_qt, adpcm_swf and adpcm_yamaha](docs/contributing/adpcm-ima-qt-swf-yamaha.md)
in MOV/AIFF-C, FLV and WAV. [pcm_dvd, pcm_bluray and the planar PCM codecs](docs/contributing/pcm-dvd-bluray-planar.md)
encode into program streams, M2TS and frame/hash listings, and decode back from them,
byte-exact with Native on their scope. Broader certification remains unfinished.

The public [QOI library APIs](docs/contributing/qoi.md) now encode/decode
bounded RGB24/RGBA packets and parse finite concatenated streams through paged
range reads. Native packet/pixel comparisons and local workerd/R2 checks cover
this scope. QOI command-line conversion accepts explicit declarations or bounded
header-based automatic probing. Finite linear video filters are connected;
general time scheduling and full filter behavior remain unfinished.

Finite QOI and [BMP command filters](docs/contributing/bmp-filters.md) now
reconfigure for changing decoded dimensions and pixel layouts while retaining
the negotiated output size and format. Native, local workerd/R2 and launcher
checks cover the documented scope; full stream/error conformance is unfinished.

The scoped [packed 10-bit codecs](docs/contributing/v210.md) encode v210
(from yuv422p10le, yuv422p and fourteen converted 8-bit layouts), r210 and r10k
(from gbrp10le), and decode raw `-f v210`/`-f v210x` input or forced
v210/v210x/r210/r10k decoders to rawvideo or framecrc with Native-compared
bytes and exit statuses. MOV/AVI muxing and 10-bit conversions remain unfinished.

The scoped [PNG command path](docs/contributing/png.md) supports bounded
image2pipe/png_pipe and automatic input, raw/PNG encoding, packet copy and
static linear scale/format filters using a trusted zlib Wasm module.
[Changing frame formats and dimensions](docs/contributing/png-dynamic.md)
rebuild filter state while retaining the first output format and dimensions,
including composed time selection and seeking. [PNG physical resolution](docs/contributing/png-phys.md)
now propagates sample aspect through filtering, selection, copy and encoding.
[Significant precision](docs/contributing/png-sbit.md) also preserves sBIT
with decoder worker state and explicit overrides.
APNG, arbitrary ancillary
metadata and complete error/resource conformance remain unfinished.

[Output display aspect](docs/contributing/image-aspect.md) now uses shared Native
ratio parsing and sample-aspect composition across PNG, QOI, PBM, BMP and the
finite rawvideo command path, including framecrc and packet copy.

[PBM output sizing](docs/contributing/pbm-output-size.md) connects `-s` to the
linear filter plan and follows Native monow encoder fallback for valid requested
pixel names, including names that have no frame storage here.

## Latest development validation

The 2026-12-04 darwin-arm64 development report passed 8,086 tests: 3,104 unit,
2,081 integration, 1,671 differential and 1,230 Workers. Thirty-five tests were
not applicable to that platform and are not counted as passing. All required
checks passed; source and reference hashes stayed stable. Five supported FATE
definitions ran, while 2,222 explicit definitions remain unexecuted.

This report covers the source captured by `61e7e70`. Later PBM rate/time and
image input-generation fixes have separate scoped checks. See the
[validation record](docs/contributing/validation-2026-12-04.md) and
[development status](docs/contributing/development-status.md). It does not
establish canonical Linux, production Cloudflare behavior, complete FFmpeg
compatibility or release readiness. Linux auxiliary PNG discovery comparison
passed its scoped matrix and its three reference profiles are reviewed. Normal
bootstrap and offline reuse passed the 39-file Linux PNG/QOI integration with
1,462 tests at `9834b2d`. The 40-file extension at `f5e82a7` passed 1,622
tests, including QOI automatic probing, linear filters and output sizing. Later
QOI rate/time changes have separate scoped checks.

### Historical v35 validation

Full local validation v35 passed 1,242 tests with no skips: 565 unit,
84 integration, 358 differential and 235 Workers tests. All 624 scoped
comparison contracts and 14 required gates passed, including five reviewed
FATE profiles. Source and reference hashes remained stable throughout the run.
The tested source snapshot is `a82b92caff2865e3b0680ee97415998b46b483b21484a42cc9c06c478267daf5`.

This is development validation against the recorded local Native oracle and
local workerd. It does not establish canonical Linux, production Cloudflare,
complete FFmpeg compatibility or release readiness. At that historical snapshot, the capability manifest
recorded 165 partial and 2,334 unimplemented entries, with none certified
conformant or bitexact. Earlier failed runs remain recorded.

## Development

Requires Node.js 24+, npm, Git, a C compiler and Make. Building the Wasm codecs
also needs Bash, Python 3, CMake and tar with xz support.

A fresh clone does not contain the git-ignored reference build, Wasm codecs or
generated test inputs that `npm run check` and the other suites read. One command
prepares them from pinned inputs and verifies their hashes:

```sh
npm run bootstrap   # reuse local toolchains/sources with --emsdk, --ffmpeg-source, ...; --offline never downloads
npm run check
```

`npm run bootstrap:check` reports what is missing without building anything. See
[environment setup](docs/contributing/environment-setup.md) for prerequisites,
reuse and offline options, measured durations and single-test commands. Native
references are pinned per platform in `compat/reference-pins.json`: macOS arm64,
and Linux x86_64 in the pinned container. See [Linux reference](docs/contributing/linux-reference.md)
for the pins, how tests resolve them, the CI and probe workflows and
the local Linux container loop (`npm run linux:test -- <files>`). The individual
steps remain available:

```sh
git submodule update --init
npm ci
npm run check
npm run reference:build
npm run codec:h264:build -- --source /path/to/clean/openh264 --emsdk /path/to/pinned/emsdk
npm run test:integration
npm run test:workers
npm run workers:bundle
npm run reference:extract
npm run fate:inventory
npm run test:differential
```

The H264 differential and Workers tests require the explicitly built codec
module. See [the H264 guide](docs/codecs/h264.md) for the pinned SDK/toolchain
and source staging procedure. Foundation unit checks do not require that build.

The root `vitest.config.mjs` limits regression discovery to `tests/` so archived
evidence cannot be executed as another copy of a test suite. For an individual
working probe in `.build/`, pass `--config tools/testing/staged.config.mjs`
explicitly; that configuration excludes saved evidence and snapshot directories.

The reference build verifies `compat/upstream.lock.json` before configuring the submodule source. Linux x86_64 is the canonical target; local builds on other platforms are development oracles, not evidence of canonical binary compatibility. Automatic external-library detection is disabled. The current reference uses built-in codecs and the exact configure flags in `compat/configure.flags`; it does not include libx264.

Current packages:

- `core`, `cli`, `avutil`: public frontend, graph/registry primitives, CLI parsing and integer media-time types.
- `avformat`, `avcodec`, `containers`, `swresample`, `swscale`, `avfilter`: the documented audio/rawvideo execution paths and scalar sample-format conversion.
- `runtime-node`, `runtime-cloudflare`, `storage-r2`: local/staged I/O, per-execution context and opt-in staged R2 output.

Only the documented backend subsets are executable. createMediaBackend is the current factory; createWavBackend remains an alias.

See [the detailed design](docs/architecture/detailed-development-design.md) for the complete target and phases. Project-wide public licensing remains pending the design's dependency/provenance audit. Component-specific notices and licenses apply to their named files, including the [swscale adaptation](packages/swscale/NOTICE).

Capability extraction currently overwrites the local manifest with platform-specific evidence. A local manifest does not assert conformance. FATE inventory only lists definitions; `npm run fate:run` executes five reviewed upstream cases with pinned input and explicit adaptations. See [FATE execution](docs/contributing/fate-execution.md). See [development status](docs/contributing/development-status.md) for remaining work.

[WAV support scope](docs/contributing/wav-support.md) documents the first partial container implementation and its native/workerd tests.

[Node filesystem adapter](docs/contributing/node-filesystem.md) provides local reference/development I/O; Core and Cloudflare packages remain free of Node built-ins.

## First executable path

Finite PCM WAV stream copy is available through an explicit WAV backend. For an existing directory containing input.wav:

```sh
npm run ffmpeg -- --root ./media -- -n -i /input.wav -c copy /output.wav
```

PNG encoding uses an explicitly supplied pinned zlib module:
`--png-zlib-wasm .build/codecs/zlib/verified-build/edge-zlib.wasm` before `--`.
See [PNG setup and command examples](docs/contributing/png.md) for the build recipe
and the supported raw/PNG inputs, encoder options, clocks and time ranges.
[Node launcher resource limits](docs/contributing/cli-execution.md#node-launcher-resource-limits)
allow explicit budgets for larger inputs.

See [CLI execution scope](docs/contributing/cli-execution.md) for the TypeScript API, supported arguments, result semantics and remaining limitations. Unsupported codec/filter options fail explicitly.

A scoped ffprobe entry point reproduces Native `-show_streams`/`-show_format`/`-show_entries` stdout byte for byte (default, compact, csv, flat, ini, json and xml writers with their options) for WAV, FLAC, raw PCM, Matroska audio, MP4/MOV (H.264, AAC-LC, MP3, QuickTime PCM), MPEG-TS, MP3 and SRT/ASS/WebVTT/MicroDVD/MPL2/LRC/SAMI/SubViewer/VPlayer/RealText/JACOsub/STL/PJS/MPSub/AQTitle subtitles (which also support `-show_packets`); other inputs and options are refused. See [ffprobe entry point](docs/contributing/ffprobe.md):

```sh
npm run ffprobe -- --root ./media -- -v error -of json -show_streams -show_format input.wav
```

[Staged R2 output](docs/contributing/r2-output.md) connects the WAV backend to persistent R2 objects with explicit write mounts and transaction recovery markers.

[PCM conversion](docs/contributing/pcm-support.md) supports explicit integer bit-depth conversion, for example `-c:a pcm_u8`, and same-format floating PCM processing.

Generate [development compatibility evidence](docs/contributing/compatibility-report.md) with `npm run compat:report` after building the native reference. The report separates scoped test success from full compatibility claims.

[Scalar sample-format conversion](docs/contributing/sample-format-conversion.md) adds integer/floating and floating precision conversions. Float-to-integer CLI processing currently requires `-cpuflags 0` and finite input within the documented scalar magnitude bound.

[PCM frame limits](docs/contributing/frame-limits.md) add output `-frames:a`/`-aframes` with native packet-count semantics, independent of I/O chunk size.

[PCM time selection](docs/contributing/time-selection.md) supports scoped `-ss`, `-t` and `-to`, with native copy/encode boundary differences and EOF limitations recorded explicitly.

[Audio filters](docs/contributing/audio-filters.md) adds [stateful reframing](docs/contributing/asetnsamples.md), [rate reinterpretation](docs/contributing/asetrate.md), packed `anull` and constant `volume` chains, including fixed/float/double precision, Q8 integer arithmetic and R2 output.

[Raw PCM input/output](docs/contributing/raw-pcm.md) adds twenty headerless formats, declared rate/channels, format-specific default encoders and R2 streaming output.

[PCM payload memory planning](docs/contributing/pcm-memory-planning.md) adapts physical read sizes to conservative aggregate buffer reservations and rejects excessive FIFO work before output. Real heap/GC and adapter memory observation remains incomplete.

[G.711 A-law/mu-law](docs/contributing/g711.md) adds companded PCM codecs, raw/WAV I/O and exhaustive native/workerd domain comparisons.

[PCM representations](docs/contributing/pcm-representations.md) adds big-endian, signed8 and unsigned16/24/32 codecs with byte-preserving float endian conversion and container-specific WAV guards.

[AIFF/AIFC](docs/contributing/aiff-support.md) adds finite chunked input/output, magic probing, nine codecs and native packet/time semantics with staged R2 verification.

[Mono/stereo remix scope and arithmetic profiles](docs/contributing/channel-remix.md) document output `-ac` conversion and reference-dependent rounding.

[AU container scope](docs/contributing/au-support.md) covers eight PCM/G.711 encodings, bounded annotation skipping and sequential known-size output.

[Default audio resampling core](docs/contributing/resampling.md) provides bounded s16/flt/dbl library and scoped PCM/G.711 CLI rate conversion, including phase interpolation fallback.

[Scoped aformat constraints](docs/contributing/aformat.md) support packed singleton sample formats and automatic filter/rate negotiation.

[Planar audio conversion](docs/contributing/planar-audio.md) supports library-level packed/planar precision conversion with bounded aggregate output planes.

[Initial rawvideo support](docs/contributing/raw-video.md) adds finite packed/planar video frames, rational frame rates, headerless I/O and native framecrc comparisons. Component-preserving RGB/YUV packing conversion is available; default BT.601 RGB/YUV444/gray conversion and [8-bit resizing](docs/contributing/pixel-resize.md) are also available. Compressed video and general color conversion remain future work.

[Default video color conversion](docs/contributing/pixel-color.md) records the fixed-point matrix, range/rounding behavior, supported pairs and native/workerd evidence.

[Default chroma resampling](docs/contributing/chroma-resampling.md) adds all YUV layout pairs and RGB-to-subsampled-YUV paths with bounded coefficient/workspace storage and recorded LGPL provenance.

[Inverse YUV color conversion](docs/contributing/pixel-inverse.md) records AArch64/scalar/x86_64 arithmetic profiles, preserved intermediate precision and an explicitly rejected nondeterministic native semiplanar condition.

Bounded one-source split video graphs and named multiple outputs are described in
[the complex video guide](docs/contributing/complex-video.md), including resource
and recoverable publication limits.

[Multiple-input frame APIs and finite rawvideo CLI execution](docs/contributing/multi-input-video.md)
provide synchronized batches, finite version-bound replay streams and multiple
rawvideo CLI inputs with scoped output clocks, `-fpsmax`, and bounded SI/binary/dB
and hexadecimal encoder-clock expressions. General stream selection and
compressed media remain incomplete.


Root v32 passed1193tests/590contracts/14gates with stable source/reference
identities. Four further filesystem/read-error continuations are now integrated.
Their isolated checks include555unit tests,scoped Native and local workerd
comparisons,and resolved dynamic registration. Root checks and the next full
validation,v33,are pending for1214tests/604scoped contracts.

The continuations cover zero explicit AAC-frequency/MDHD fallback,selected-stream
mux failures,graceful overwrite refusal,default and six timed multi-output
schedulers,and typed initial input/missing local output-parent statuses.
[Execution statuses and VFS policy](docs/compatibility/execution-exit-codes.md)
describe the scoped0/234/254results,cancellation,publication effects and adapter
requirements. AAC compressed decoding,full MOV/MP4 behavior,generic error/log/
permission protocol,production Workers and full FFmpeg compatibility remain
unfinished. Later publication races can still produce explicitly reported
partial effects;cross-object atomic commit is not claimed.


### Initial directory reads and normal raw multi-input selection (scoped continuation)

The integrated continuation handles initial directory reads separately from opening inputs. Fixed Native evidence retains1,932cases:all statuses match,1,600cases match complete output existence/bytes,and332cases retain386known output differences. No metadata or publication differences are counted as exact output matches. The default raw multi-input/output path now uses bounded replay and preserves each accepted input generation. Six explicit timed schedulers retain selected-input diagnostics and ignore unused directory read failures,matching the tested Native cases.

These changes have scoped Node and local workerd evidence,not full conformance. Valid headered BMP/MP4/H264 xerror policy,general midstream I/O,non-bitexact metadata,full OS behavior and production verification remain incomplete. See `compat/behavior-specs/node-input-directory/README.md` and `compat/known-differences/node-input-directory.json`. Eleven new contracts bring the current Root to604contracts and an expected1,214Vitest tests;dynamic collection is registration evidence only,and full Root v33 validation is still pending.


### Reference serialization metadata continuation (isolated)

A separate candidate selects the fixed FFmpeg9.0.2 mux serialization profile on CLI paths while retaining low-level API defaults. Default WAV INFO/ISFT and framecrc software identity match the target;bitexact output suppresses them. Scoped WAV layout/empty-fact fields and H264 output-fflags-bitexact are covered by336Native cases/462executions with complete byte equality. The unchanged1,932directory cases retainallcaseIDs:32metadata differences are now resolved,1,632outputs-case sets are exact,and300cases/354output differences remain. Native regeneration matches across independent directories. This is not full metadata/mux or production conformance.


### Node launcher build-cache continuation (isolated)

A separate candidate reuses verified compiled launchers for matching trusted workspace source/configuration,while every invocation still validates arguments,verifies any codec module and executes a fresh job. Source/file additions and workspace-link changes invalidate or disable caching;corruption rebuilds;unavailable caches fall back to fresh compilation. The original256labelled-case Native integration and60-second limit are unchanged and pass scoped cached runs. Alternating small-command measurements observed about97ms->67ms mean subprocess wall time under concurrent validation load;this is not media throughput or a full-suite result. Rootv33stillhas an authoritative integration timeout and remains frozen while its remaining suites run.

### Metadata and WAV remediation: v34 validation failed

The terminal v33 development run failed solely on the original 256-case Node
launcher integration test's 60-second timeout; its other 1,213 tests passed,
with stable source and reference artifacts. That failure remains recorded.
The launcher cache, fixed-reference metadata serialization and scoped WAV
channel-layout corrections are now integrated with Native differential and
actual workerd evidence. The full v34 run finished with 1,225 of 1,229 tests
passing and four timeouts (three differential tests and one Workers test),
with stable source and reference artifacts. That failed run remains recorded.

Two exhaustive video differential matrices now use at most two independent
Native child processes, with case-local inputs, cancellation and awaited cleanup.
All 18,816 resize and 10,080 negotiation byte comparisons and their original
180/120-second deadlines are retained. Separate candidate runs passed in about
94/40 seconds; these observations do not establish a full-suite pass. Four
process-lifecycle unit tests are added. The subsequent full v35 validation passed.
Targeted green checks do not establish complete FFmpeg compatibility.

### Scoped default channel-layout support

CLI defaults for raw PCM/WAV to WAV and framecrc now use all13 default layouts
returned by the fixed Native libavutil API, including10/12/14/16/24channels.
Native-profile WAV output accepts exact unsigned64-bit semantic masks while
preserving the existing legacy numeric-mask behavior. The Native reference
serialization rules remain explicit; this is not general multichannel codec
conformance. Scoped validation covers512API outputs,512independent Node CLI
outputs and512actual-workerd cases, plus the layout/mask controls. These changes
are included in the passing full v35 validation with1,242tests/624contracts.

### R2 output staging buffers

Small writes start with at most4KiB of staging capacity, bounded further by
the declared output limit. The buffer grows once when needed, while multipart
part sizes and atomic publication remain unchanged. Real workerd tests compare
whole output hashes across small, budget-limited, growing and multipart writes.
These checks do not prove production Worker peak memory.
