# Development status

WMA v1/v2 encoding and the asf muxer: ports of libavcodec/wmaenc.c (on the decoder's ff_wma_init state, with the
forward NEON av_tx MDCT) and libavformat/asfenc.c encode PCM WAV (u8/s16/s24/s32, mono or stereo, 8-48 kHz) to
.asf/.wma/.wmv, -f asf and framecrc/framemd5, with -b:a and -packet_size. Packets, headers, payload layout and the
trailer's header rewrite match Native byte for byte, including single-payload fragments at high bit rates; encoded
files round-trip through the asf demuxer and the wma decoders. Video streams (ASF stream copy), chapters, languages,
-metadata, resampling and float input are refused. See [WMA encoders and ASF muxer](wma-encoder-asf-muxer.md).

HuffYUV and FFVHuff now encode and decode the 8-bit scope (huffyuv yuv422p/rgb24/bgra;
ffvhuff yuv420p/yuv422p/yuv444p/gray/gbrp/yuva420p/rgb24/bgra) with left/plane/median
prediction and ffvhuff context tables. Packets, extradata and complete seekable AVI
files match Native byte for byte; AVI decoding to rawvideo/framecrc matches Native.
High bit depth, automatic conversion, two-pass and non-deterministic threading are
refused. See [HuffYUV](huffyuv.md).

SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub and AQTitle join the text subtitle path: ports
of their libavformat demuxers (with the SMIL chunk reader, queue merging and the reference libc's unstable qsort order)
and of the sami, subviewer, realtext, jacosub and vplayer/stl/pjs/subviewer1 decoders, the jacosub muxer for stream copy,
probe-score ordering over every text subtitle probe (a unique best score wins, ties do not), read_header failures,
the Matroska header failure for codecs without a Matroska ID and the decode error rate exit (status 69). Conversions to
srt/ass/webvtt/lrc/framecrc/framemd5, JACOsub copy and ffprobe match the pinned reference byte for byte over hand-made
fixtures and 1500 generated files. Low-score probes, the JACOsub date codes, text streams into Matroska and these inputs
into MP4/WebM are refused. See [legacy text subtitles](legacy-text-subtitles.md).

MicroDVD, MPL2 and LRC join the text subtitle path: ports of microdvddec.c/microdvdenc.c, mpl2dec.c and
lrcdec.c/lrcenc.c in libavformat and of the microdvd, mpl2 and text decoders in libavcodec demux `.sub` (frame timing
from the {1}{1}fps line, the 23.976 default or -subfps, {DEFAULT} headers), `.txt`/`.mpl2` (deciseconds) and `.lrc`
(metadata, offset, several timestamps per line) files, decode MicroDVD tags, MPL2 markers and raw text (keep_ass_markup)
to ASS, copy MicroDVD into the microdvd muxer (no encoder exists, so other codecs fail like Native) and write LRC from
subrip/text streams with Native's metadata, precision and fraction rounding (0.9995 s is `[00:00.100]`), plus
conversions to srt/ass/webvtt/framecrc/framemd5 and ffprobe. About 2090 ffmpeg and 1280 ffprobe commands over 8 fixtures
and 450 generated files match the pinned reference byte for byte. The mpl2 extension fallback, lrc's low probe score,
-subfps expressions, -map_metadata and these inputs into MP4/WebM are refused. See [MicroDVD, MPL2 and LRC](microdvd-mpl2-lrc.md).

Opus decoding: a port of libavcodec/opus (dec.c, silk.c, celt.c, dec_celt.c, pvq.c, rc.c, parse.c, tab.c, dsp.c) reads
OpusHead (families 0 and 1, copied and silent channels, gain, pre-skip) and the code 0-3 and multistream packet framing,
and decodes SILK, CELT and hybrid frames with the redundancy frames, the SILK resampler (the swresample port with
filter_size 16) and the CELT delay and sync FIFOs. The float code follows the pinned darwin-arm64 objects: clang's
fmuladd contraction and vectorized reductions, the host exp2f/__sincosf_stret (reproduced in libm.ts), the av_tx 15xM
PFA inverse MDCT over the NEON fft4/fft8/fft16/fft32 codelets (the first two added to the shared model) and the NEON
postfilter/deemphasis. The Vorbis route is generalized to carry it: Ogg, Matroska and WebM inputs decode to
WAV/AIFF/AU/raw PCM/framecrc/framemd5 with the AV_CODEC_CAP_DELAY drain (the drained frame keeps the last packet's pts
and skip side data, as decode.c's last_pkt_props does), and ffprobe covers Matroska/WebM Opus. The reference-host libm
module moved from libavfilter to @edge-ffmpeg/swresample so that the decoder shares darwinSin/darwinExp2. The tables,
libm functions, 32 inverse MDCTs and 48 DSP cases match the pinned static libraries and host libm, every fixture (RFC
6716/8251 test vector runs, reference-encoded CELT, multistream 5.1, gain and trimming variants) matches the pinned
reference over 16 output variants, and all twelve test vectors decoded byte-exact during development. Mapping
families 2 and 255 and a silent channel after its stream's channel are refused. See [Opus decoder](opus.md).

DTS core decoding: a port of dcadec.c/dca_core.c, dcadsp.c, dcadct.c, synth_filter.c and dca_parser.c decodes the
core substream (channel arrangements 0-9 with 64x/128x LFE, Huffman/block/raw quantization, transients, high-frequency
VQ, ADPCM, joint intensity, sum/difference) from raw `.dts` (dts_probe, the `.dts` extension bonus and its mp3 tie, the
DCA parser with junk and truncation; 16-bit BE/LE and 14-bit BE/LE bitstreams) to s16le/s32le/f32le/WAV/framemd5/
framecrc, and copies it into the raw dts muxer; Matroska files with one A_DTS track decode and copy the same way, with
the av_rescale_delta frame clock. The default float path reproduces the pinned arm64 NEON synthesis filter,
the 32-point inverse MDCT over an emulated ff_tx_fft16_ns_float_neon and the NEON LFE interpolation; `-bitexact`/`-flags
+bitexact` selects the fixed-point S32P path. Both match native byte for byte on encoder-made and synthesized streams.
XCH/XXCH/X96/XBR and the extension substream (XLL, LBR) are refused unless `-core_only 1`; DTS in MPEG-TS is refused. See [DTS core decoder](dts.md).

mov_text (3GPP timed text) joins the subtitle path and the MOV family: ports of movtextenc.c/movtextdec.c encode
SRT/ASS/WebVTT into mp4, mov (QuickTime `text`) and ipod with movenc.c's tx3g entry, handlers, `nmhd`/`gmhd` and
subtitle end samples (style records for bold/italic/underline/colour/alpha/font/size, highlight boxes), decode MP4/MOV
tx3g/text tracks (mov.c's entry and edit list, every modifier box) to SRT/ASS/WebVTT/framecrc/framemd5, copy mov_text
tracks MP4->MP4/MOV/iPod next to copied H.264/MPEG-4/AAC (through the byte-exact MOV-family writer, now also in MP4
mode), and mux a second text input encoded to mov_text next to copied MP4 streams. 844 commands match the pinned
reference byte for byte, with Native's failures (missing codec tags and encoders, muxer stream limits, invalid
durations) reproduced. 3gp/3g2/psp and Matroska mov_text, re-encoding MP4 mov_text and input seeking on MP4 subtitle
inputs are refused. See [mov_text subtitles](mov-text.md).

The webm muxer (`-f webm`, `.webm`) is the WebM mode of the Matroska port: DocType webm and its DocTypeVersion, no CRC32,
the WebM display size, ff_webm_codec_tags with Native's codec failure, D_WEBVTT tracks, Opus CodecDelay/SeekPreRoll/TOC
BlockDurations/DiscardPadding, Xiph-laced Vorbis, subtitle cues with CueDuration and the
-cluster_size_limit/-cluster_time_limit/-live 0/-dash 0 options. It writes Ogg Opus/Vorbis stream copies (also into
Matroska), WebVTT/SRT/ASS subtitles (copy and the webvtt encoder) and Matroska/WebM VP8/VP9/Opus stream copies, with the
parser key frames, the VP9 decoder colour and the Opus skip samples of demux.c. 299 commands match the pinned reference
byte for byte, and Native's failure for FLAC, MP4, PCM and SRT/ASS streams is reproduced. Non-bitexact runs, live/dash
layouts, encoders other than webvtt, Vorbis/AV1 stream copy from Matroska input and the remaining WebM element cases are refused. See
[WebM muxer](webm-mux.md).

Vorbis decoding: a port of vorbisdec.c (with vorbis.c, xiph.c and vorbis_data.c) in libavcodec reads the identification
and setup headers (dense, sparse and ordered codebooks, lookup type 1, floor 1, residue types 0/1/2, submaps, coupling,
modes) and decodes audio packets through the checked little-endian reader, the emulated VLC tables, the NEON inverse
coupling, av_tx's inverse MDCT with scale -1 (now with the 16- and 32-point NEON codelets) and the NEON overlap-add.
Ogg, Matroska and WebM inputs decode to WAV/AIFF/AU/raw PCM/framecrc/framemd5 with decode.c's skip and discard rules,
Matroska CodecDelay/DiscardPadding and ffmpeg_dec.c's frame timestamps (gaps included); ffprobe covers Matroska Vorbis.
The tables and 104 kernel cases match the pinned static libraries, and 21 fixtures (reference-encoded stereo and
test-writer streams for mono, quad, 5.1, 7.1 and every block size) match the pinned reference byte for byte over 15
output variants. Floor 0, fact-chunk WAV over timestamp gaps and high decode error rates are refused; corrupt setup
headers fail with Native's status 183. See [Vorbis decoder](vorbis.md).

WebVTT joins the text subtitle path: ports of webvttdec.c/webvttenc.c in libavformat and libavcodec demux `.vtt` files
(NOTE/STYLE/REGION skipping, cue identifiers and settings as packet side data, MM:SS and HH:MM:SS timings), decode cue
text to ASS (b/i/u tags, escapes, character references, inline timestamps as {\kf} karaoke) and encode ASS back to
WebVTT tags, for vtt->vtt stream copy (side data kept) and re-encode, vtt<->srt, vtt<->ass, framecrc/framemd5 with the
WebVTT side data and ffprobe. About 1260 ffmpeg and 920 ffprobe commands over 8 fixtures and 160 generated files match
the pinned reference byte for byte. WebVTT in Matroska/WebM, the demuxer's -kind option and undeclared .vtt inputs
without the WEBVTT signature are refused. See [WebVTT](webvtt.md).

The showspectrum and showspectrumpic audio visualization filters (avf_showspectrum.c) now run in a `-filter_complex` graph
fed by one WAV, raw PCM or FLAC input, and through the library API. Every slide mode, both orientations, combined and
separate channels, all 15 colour schemes, all six scales, both frequency scales, magnitude and phase, zoom (start/stop, the
chirp-z transform), overlap, fps, drange/limit, opacity and the legend with its 8x8 font are ported as written, over av_tx's
NEON split-radix FFT and the host's binary32 libm functions reproduced instruction by instruction. Pictures are yuv444p,
yuvj444p, yuva444p, or RGB/gray through the auto-inserted scaler, and go to rawvideo (cfr), framecrc/framemd5 (vfr), BMP and
PNG. Pictures, pts, listings and Native's error statuses match the pinned reference byte for byte; PNG matches the PNG
encoder reference. Non-power-of-two FFT lengths, uphase, the other windows, legends Native draws outside the picture and the
limited-range YUV scaler targets are refused. See [showspectrum](showspectrum.md).

The showwaves and showwavespic audio visualization filters (avf_showwaves.c) now run in a `-filter_complex` graph fed by
one WAV, raw PCM or FLAC input, and through the library API. Every mode (point, line, p2p, cline), scale (lin, log, sqrt,
cbrt; the host's log10 and cbrt reproduced bit for bit), draw mode, split_channels, colors, n/rate and showwavespic's
average/peak columns is ported as written. Pictures are rgba, gray8, or rgba converted by the auto-inserted scaler, and go
to rawvideo (cfr), framecrc/framemd5 (vfr), BMP and PNG. Pictures, pts, listings and Native's error statuses match the
pinned reference byte for byte; PNG matches the PNG encoder reference. Chained filters, float input without -cpuflags 0,
forms that overflow int or draw outside the picture in Native, and the audio rows framecrc/framemd5 add without -an are
refused. See [showwaves](showwaves.md).

Text subtitles are the first subtitle path: SRT and ASS inputs are demuxed (srtdec.c/assdec.c over subtitles.c, with the
event-number cache, sorting, duplicate drop and queue seek), decoded (the subrip decoder's HTML-ish markup to ASS, the ass
decoder), encoded (the subrip/srt encoder over ass_split.c with styles and the override-tag stack, the text and ass/ssa
encoders) and muxed (srtenc.c, assenc.c with ReadOrder reordering), or stream-copied, into .srt/.ass/.ssa, framecrc and
framemd5, with the CLI's subtitle timestamps (input seek and ts_offset, of_streamcopy, do_subtitle_out's unshifted pts,
mux_fixup_ts, avoid_negative_ts for srt) and ffprobe -show_streams/-show_format/-show_packets. The C library conversions
the ports rely on (sscanf, strtol, atoi) are reproduced and checked against recorded darwin-arm64 libc results. About
2300 ffmpeg and 1070 ffprobe commands over fixtures and 320 generated hostile files match the pinned reference byte for
byte. Subtitles in other containers, burn-in, -copyts, several maps and UTF-16 input are refused; -sub_charenc fails like
Native (no iconv). See [Text subtitles](subtitles.md).

MP3 output (`-f mp3`, `.mp3`) now stream-copies MPEG audio layer III from MP3 files and MPEG-TS inputs through a port of
mp3enc.c and id3v2enc.c: the ID3v2.3/2.4 tag with the metadata conversions and UTF-16/UTF-8 text frames, TXXX and PRIV,
the Xing/Info frame with its TOC, LAME tag, ReplayGain, encoder delay/padding and CRCs as the trailer rewrites it, the
optional ID3v1 tail and the `id3v2_version`/`write_id3v1`/`write_xing` options, with the CLI's metadata mapping,
`-metadata` and output `-ss`/`-t`/`-frames`. 231 commands match the pinned reference byte for byte; encoding (no MP3
encoder in the build), MP1/MP2 and option failures fail as Native does. Attached pictures, pipe output, input seeking and
MP4/Matroska sources are refused. See [MP3 muxer](mp3-muxer.md).

The MJPEG encoder writes `.jpg`/`.jpeg` image2 files, image2pipe and the raw `mjpeg` muxer (`-f mjpeg`, `.mjpg`/`.mjpeg`). It is a port of mjpegenc.c, mjpegenc_common.c, the package-merge optimal Huffman tables with AV_QSORT's tie order, and the mpegvideo intra quantizer at a fixed `-q:v`. Both forward DCTs are included: the AArch64 NEON one that `dct=auto` picks, and `jfdctint` for `-dct int` and `-cpuflags 0`. It takes declared rawvideo yuv420p/422p/444p (converted to full range like the JPEG-only color range negotiation does) and yuvj*, plus decoded JPEG input, including scale thumbnails. 400+ commands match the pinned darwin-arm64 reference byte for byte. Rate control without `-q:v`, slice threading, the linux-x64 SSE2 path, filters on rawvideo input, framecrc/AVI/Matroska/MP4 and non-JPEG decoded inputs are refused. See [MJPEG encoder](mjpeg-encoder.md).

The image2 demuxer reads numbered image sequences (`-i img%03d.bmp`, `-f image2`): find_image_range with `-start_number`/`-start_number_range`, the single-file fallback, `-pattern_type`, `-framerate` and `-loop`, one whole file per packet through the VFS. BMP, PPM/PGM/PGMYUV/PBM/PAM, JPEG, QOI and (with `-c:v gif`) GIF images decode to rawvideo/framecrc/framemd5 or are stream copied; ffprobe prints their streams and format. bmp_pipe is certified on concatenated BMP streams. Byte-exact with the pinned reference; PNG and other undecoded codecs, glob magic, `-ts_from_file` and filters are refused. See [image2 demuxer](image2-demuxer.md).

The yuv4mpegpipe demuxer reads YUV4MPEG2 input (`-f yuv4mpegpipe`, including `-i pipe:0`, or a `.y4m` file with the magic): yuv4_read_header with every tag form and Native's failures and exit statuses, FRAME lines with parameters, yuv4_read_seek under input `-ss`, and find_stream_info's rates. yuv420p (jpeg/mpeg2/paldv siting), yuv422p, yuv444p and mono are stream copied to framemd5/framecrc/rawvideo/yuv4mpegpipe or decoded through the rawvideo backend to rawvideo/framecrc/framemd5/yuv4mpegpipe, carrying the stream SAR, field order, chroma location and colour range; ffprobe prints the stream and format. Byte-exact with the pinned reference; high bit depth, 4:1:1 and alpha formats, filters on a stream with a SAR, and full-range YUV to non-YUV conversion are refused. See [yuv4mpegpipe demuxer](yuv4mpeg-demuxer.md).

The ffmetadata muxer and demuxer (`-f ffmetadata`, `.ffmeta`) now come from ports of ffmetaenc.c and ffmetadec.c with
the ffmpeg CLI's metadata and chapter mapping: `-i in.{mp4,mkv,mp3,flac,ogg} -f ffmetadata out.txt` writes the global,
`[STREAM]` (for `-map ... -c copy` streams) and `[CHAPTER]` metadata of the MP4 (brands, creation times, iTunes text
items, `trkn`/`disk`, track language/handler/compressor), Matroska, MP3, FLAC (Vorbis comments and CHAPTERxxx chapters)
and Ogg demuxers and of ffmetadata files; `-map_metadata` (g, s, c, p, -1, output specifiers), `-map_chapters`,
`-metadata[:g|s|c]` and mux.c's `encoder` handling reproduce Native's dictionaries and fatal messages. An ffmetadata file
is also the second input of MP4 to Matroska H.264 stream copy. The differential suite compares every command byte for
byte with the pinned reference. Custom iTunes items, Matroska chapters, chapter writing by the Matroska muxer and any
metadata into MP4-family outputs are refused. See [ffmetadata](ffmetadata.md).

The concat demuxer (`-f concat`) now reads ffconcat scripts through a port of concatdec.c for PCM WAV inner files with
one stream layout: the script grammar (`file` with `av_get_token` quoting, `duration`, `inpoint`, `outpoint`,
`file_packet_meta`, `file_packet_metadata`, `stream`, `exact_stream_id`, `stream_meta`, `chapter`, comments, the version
line), `-safe` with Native's unsafe-name, whitelist and read-only protocol failures, relative paths against the script's
location, `-segment_time_metadata`, the per-file timestamp delta, the inpoint seek and outpoint cut, the CLI's
`ts_offset` and `mux_fixup_ts` repair, and later files that fail to open ending demuxing with status 0. Stream copy and
PCM decoding write WAV, W64, AIFF, AU, raw PCM, framecrc/framemd5/framehash and the digest muxers; 462 commands match
the pinned reference byte for byte. Other inner formats (MP3, FLAC, MP4/MOV, MPEG-TS, Matroska, Ogg, FLV), nested
scripts, mismatched layouts, inpoints past a file's end and the `concat:` protocol are refused. See
[Concat demuxer](concat-demuxer.md).

FLV input and output (`-f flv`, `.flv`) now come from ports of flvenc.c and flvdec.c for classic FLV: H.264, AAC, MP3
and `pcm_s16le`/`pcm_u8` are stream-copied from MP4/MOV, MP3, FLV and (through the registry's `flv` descriptor, also
encoding) WAV/raw PCM inputs, with the onMetaData tag (input metadata, data rates, frame rate, the duration and
filesize a measuring pass backfills), the AVC/AAC sequence headers, the AAC multichannel configuration tag and the AVC
end-of-sequence tag. FLV files are listed with framecrc/framemd5 (the h264 and mpegaudio parsers, the SPS VUI and
decoder frame-size durations, find_stream_info's AAC parameters), remuxed and their AAC/MP3 decoded to PCM outputs.
257 commands match the pinned reference byte for byte; unsupported sample rates fail like Native. Enhanced FLV, other
codecs, encoding, `add_keyframe_index`, live RTMP and MP4/MPEG-TS output of FLV input are refused. See [FLV](flv.md).

Ogg input and output (`-f ogg`, `.ogg`/`.oga`/`.opus`) now come from ports of oggdec.c (with the FLAC, Vorbis, Opus and
skeleton parsers, the end-of-file duration pass, the Opus pre-skip and end trimming and the Vorbis first/last page rules)
and oggenc.c (headers, VorbisComment, page filling with `page_duration`, granules, CRC, bitexact serial numbers). Ogg
files are stream-copied into the ogg/oga/opus muxers and (FLAC) into Matroska, listed with framecrc/framemd5 (including
packet side data), probed with ffprobe `-show_format`/`-show_streams`/`-show_packets`, and decoded (FLAC); FLAC files are
copied and WAV/raw PCM encoded to FLAC into Ogg. Outputs match the pinned reference byte for byte on Native-encoded and
crafted inputs (non-bitexact files apart from the random serial). Vorbis/Opus decoding and encoding, chained and
multiplexed streams, other codecs and time selection on Ogg input are refused. See [Ogg](ogg.md).

MPEG-TS output (`-f mpegts`, `.ts`/`.m2t`/`.mts`) now stream-copies H.264, AAC and MPEG audio through a port of
mpegtsenc.c with its default options: PAT/PMT/SDT, the VBR PCR period, PES packets with adaptation-field stuffing, audio
PES grouping, the 1.4 s timestamp offset, access unit delimiters and the nested adts muxer for raw AAC. The mux.c layer
(auto-inserted `h264_mp4toannexb`, DTS interleaving, `avoid_negative_ts`) and the CLI's copy timestamps
(`av_rescale_delta`) come with it. Inputs are MP4/MOV (H.264 + AAC), MP3/MP2 files and MPEG-TS remuxes. Output matches the
pinned reference byte for byte on the fixtures, the edited MP4 inputs and 1968 of the 2525 frozen MP4 corpus inputs (the
rest fail as Native does or are refused by name). M2TS, muxer options, encoding, other codecs and Matroska input are
refused. See [MPEG-TS muxer](mpegts-muxer.md).

ALAC (Apple Lossless) now encodes and decodes through TypeScript ports of alacenc.c and alac.c. `-c:a alac` takes
pcm_s16le/pcm_s24le WAV input in the ALAC channel layouts (mono to 7.1(wide)) and writes m4a (ipod), mp4 (MODE_MP4 of
the MOV-family writer, with `btrt`), mov (SoundDescription v1 with `wave`/`chan`), Matroska `A_ALAC` under bitexact and
framecrc/framemd5, byte-identical to the pinned reference for every compression level, prediction-order range 1..30
(the LPC uses the darwin-arm64 lpc.c model of the FLAC encoder), frame length and rate tested; frames Native aborts on
(put_bits buffer assertion) are refused. MP4/MOV (including QuickTime v1 `wave` entries) and Matroska `A_ALAC` decode to
WAV/AIFF/AU/raw PCM/framecrc/framemd5, also for Apple-encoded fixtures. ALAC stream copy outside CAF and conversions
before the encoder are refused. See [ALAC](alac.md).

Apple CAF input and output (`demuxer.caf`, `muxer.caf`) port cafdec.c, cafenc.c and caf.c: PCM CAF files go through the
PCM backend (every PCM muxer, filters, seeks and limits; the caf muxer for every PCM codec with a caf tag), ALAC encodes
into CAF and ALAC/AAC CAF files decode, ALAC and adpcm_ima_qt stream-copy into CAF, every codec lists through
framecrc/framemd5 copy, and ffprobe reports CAF files, byte-identical to the pinned reference on Native- and
afconvert-written files. See [CAF](caf.md).

AAC-LC audio in MP4/MOV, Matroska (`A_AAC`) and raw ADTS input now decodes through a TypeScript port of the float
`aac` decoder: AudioSpecificConfig and PCE output configuration with Native's channel remapping, section,
scalefactor and spectral Huffman decoding, M/S, intensity stereo, PNS with the decoder's LCG, TNS and the
long/start/stop/eight-short filterbank, whose av_tx inverse MDCT runs over the instruction-level model of
`ff_tx_fft_sr_ns_float_neon` (now shared with atempo from `packages/swresample/src/tx-float.ts`). Decoded output is
byte-identical to the pinned reference on 32 native-encoder fixtures (mono to 7.1, 8-96 kHz, transients, PNS/IS, PCE)
and 457 CLI commands; the tables and DSP kernels match the pinned static libraries. HE-AAC (explicit or first-frame
implicit SBR), PS, other object types, coupling elements, MPEG-TS AAC, filters, time selection and `-cpuflags` are
refused before any output. See [AAC-LC decoder](aac.md).

ADTS output (`-f adts`, `.aac`, `.adts`) now stream-copies AAC tracks out of MP4/MOV files through a port of
adtsenc.c: AudioSpecificConfig parsing with Native's refusals, the one-time PCE, the 7-byte header (including the
14-bit frame-size quirk) and `write_mpeg2`. Output files are byte-identical to the pinned reference for Native-encoded
inputs, rewritten AudioSpecificConfigs and all 2525 frozen MP4 corpus inputs; refusals match Native's message and exit
status. ID3v2/APE tags, encoding and non-MP4 inputs are refused. See [ADTS muxer](adts-muxer.md).

Raw H.264 output (`-f h264`, `.h264`/`.264`) is written by a port of the raw
`h264` muxer for stream copy from MP4/MOV, Matroska and MPEG-TS inputs. For AVCC
input, the muxer's `check_bitstream` inserts a port of `h264_mp4toannexb` (avcC
SPS/PPS before IDR slices, in-band and multiple parameter sets, the `-fflags`
autobsf switch). Annex B MPEG-TS input passes through. The 26 frozen and 71
edited MP4 inputs, 15 rewritten avcC records, and the Matroska and MPEG-TS
fixtures match the pinned reference byte for byte. So do Native's encoder and
stream-check errors. Encoding, time selection and pipe output are refused. See
[raw H.264 muxer](h264-raw-muxer.md).

Raw HEVC input (`-f hevc`, `.hevc`/`.h265`/`.265`) is demuxed by a port of the
raw `hevc` demuxer with the hevc parser (`hevc_find_frame_end`, the VPS/SPS/PPS
parsers) and the stream parameters the decoder exports during
`find_stream_info`. It is copied to framecrc/framemd5, hevc, mp4 (`hev1`,
`ff_isom_write_hvcc`), matroska and mpegts (stream type 0x24 with AUD insertion),
and read by ffprobe. The raw `hevc` muxer also takes MP4 `hvc1`/`hev1` and
Matroska `V_MPEGH/ISO/HEVC` input through a port of `hevc_mp4toannexb`.
`-f mp4` and `-f mj2` name the mov demuxer. 18 libx265 fixtures, their
reference MP4/Matroska copies and concatenations that change the SPS match the
pinned reference byte for byte (383 comparisons). There is no HEVC decoder. See [raw HEVC](hevc-raw.md).

Baseline JPEG input now decodes through a TypeScript port of mjpegdec.c (marker
walk, DQT/DHT/SOF/SOS/DRI/APPn/COM, restart segments, the pixel format switch)
with the C and AArch64 NEON simple IDCTs, the mjpeg_parser framing of jpeg_pipe
and image2pipe, and the probe rounds that send a `.jpg` to jpeg_pipe or the image2
single-file packet. 265 commands match the pinned darwin-arm64 reference byte for
byte (rawvideo, framecrc, framemd5, filters, conversions, aspect ratios, decode
errors, probing, the Node launcher). Progressive/arithmetic/lossless/JPEG-LS,
non-8-bit, RGB/CMYK, EXIF-rotated inputs, other encoders and muxers remain
refused; linux-x64 (C IDCT) and the Workers suite were not run. See
[JPEG / MJPEG](mjpeg.md).

Matroska input (H.264, PCM, FLAC and rawvideo tracks) now goes through a TypeScript
port of the matroskadec.c subset the matroska muxer and typical mkvmerge files use:
EBML header, SeekHead targets, Info, Tracks, Tags, SimpleBlock/BlockGroup and
Xiph/fixed/EBML lacing. `-c copy` framecrc/framemd5 listings (with the demux.c and
CLI packet clock, including H.264 reorder DTS), decoding through the PCM, FLAC,
rawvideo and H.264 backends, and ffprobe fields of audio files match the pinned
reference. WebM codecs, compression, encryption, subtitles and attachments are
refused. See [Matroska demuxer](matroska-demux.md).

MPEG-TS input now goes through TypeScript ports of the mpegts demuxer (packet
size detection, PAT/PMT with CRC checks, PES reassembly with 33-bit PTS/DTS)
and the libavformat layer above it (H.264 and mpegaudio parsers,
compute_pkt_fields, find_stream_info, the PTS duration estimate). H.264 and
MPEG audio streams are copied to framecrc/framemd5 or decoded (H.264 through
the OpenH264 module, Layer III through mp3float); 131 complete CLI commands,
the Node launcher and full ffprobe stream/format text match the pinned
reference on the current darwin-arm64 host. Seeking, AAC/AC-3/HEVC/subtitle
selection, scrambled and multi-program inputs remain refused. See
[MPEG-TS](mpegts.md).

MP3 input now goes through TypeScript ports of the mp3 demuxer (ID3v2/ID3v1,
Xing/Info/LAME and VBRI headers, the parser packet timeline and skip/discard
side data) and the Layer III decoders. `mp3float` is the default, with the
reference NEON synthesis window or the `-cpuflags 0` C window. `mp3` is the
fixed-point decoder. Tables, DSP kernels, decoder output, ffprobe fields and
packets, and 540 complete CLI commands match the pinned reference on the
current darwin-arm64 host. Seeking, time selection, filters and metadata output
remain refused. See [MP3](mp3.md).

Layer I and Layer II input now decodes through the same context:
`mp_decode_layer1`/`mp_decode_layer2`, allocation tables, scale-factor
selection and grouped quantization, in float and fixed builds. The fixed
`mp1`/`mp2` decoders are the CLI default, as Native's registration order makes
them, and `mp1float`/`mp2float` are available on request. The mp3 demuxer
reports codec mp1/mp2 from the frame headers, and `-c copy` writes
framecrc/framemd5 for all layers. Tables, unscaling, decoder output, ffprobe
fields and packets, and 644 CLI commands match the reference on 28 fixtures.
Free format and CRC concealment remain unfinished. See [MP1/MP2](mp2.md).
The mp2 (float) and mp2fixed Layer II encoders port mpegaudioenc.c: the
analysis filterbank, scale factors, the fixed-SMR bit allocation and both
quantizers, with `-b:a` parsed like av_opt_set. PCM input encodes to the raw
mp2 muxer, WAV (WAVE_FORMAT_MPEG) and frame/hash listings byte-exact with the
reference, including the 481-sample initial padding, the padded last frame and
its skip-samples side data. Other sample rates (native resamples implicitly),
downmixing, AVI/Matroska/MPEG-TS/W64 output and decoded inputs are refused.
See [mp2 encoder](mp2-encoder.md).
The ac3 (float) and ac3_fixed AC-3 encoders port ac3enc.c, ac3enc_template.c and the
forward MDCTs of libavutil/tx: coupling, rematrixing, exponent strategies, the CBR
bit allocation search, quantization and the CRCs, with the NEON ac3dsp, FFT and
fused-multiply-add arithmetic of the arm64 reference for the float encoder. WAV
input (u8/s16/s24/s32/f32/f64) encodes to raw ac3, Matroska, MP4/MOV/M4A and
MPEG-TS byte-exact with the reference, including the 256-sample initial padding,
the padded last frame and the encoder options. The alternate bitstream syntax,
remixing, resampling and other inputs are refused. See [AC-3 encoders](ac3-encoder.md).
The eac3 encoder ports eac3enc.c and the E-AC-3 branches of ac3enc.c on the same
class: the 1/2/3/6-block rate plan with Native's invalid bit rate errors, the
frame exponent strategy, the implied coupling states, the E-AC-3 header, blocks and
CRC. WAV input encodes to raw eac3, Matroska and MP4 (ec-3 with dec3, frames of
fewer than six blocks joined into six-block samples) byte-exact with the reference;
the metadata options, other containers and the fixed arithmetic are refused. See
[E-AC-3 encoder](eac3-encoder.md).
The mpeg1video and mpeg2video encoders port mpeg12enc.c, the mpegvideo_enc.c picture
queues and macroblock coding, EPZS motion estimation with half-pel refinement and
B-frames, the one-pass rate control of ratecontrol.c and the slice-context split, with the
NEON forward DCT and simple IDCT of the arm64 reference (the C pair under `-cpuflags 0`).
lavfi video sources and declared rawvideo input (converted to yuv420p like the inserted
scaler) encode to raw `.m1v`/`.m2v`, MPEG-TS and Matroska byte-exact with the reference
at a fixed `-q:v` and with the default `-b:v` rate control, `-bf`, `-g`, `-threads`,
`-aspect`, `-intra_vlc` and the listed frame rates; automatic threads follow the reviewed
16-CPU profile. Interlaced coding, 4:2:2, trellis, RD macroblock decisions, 4MV/qpel,
two-pass and VBV rate control are refused. See
[MPEG-1/2 video encoders](mpeg12-video-encoder.md).
The mpeg4 encoder ports mpeg4videoenc.c with the H.263 helpers and the MPEG-4 branches
of the mpegvideo_enc.c core (low-delay I/P VOPs, VOS/VOL/GOP/VOP headers, DC and AC
prediction, the unified run-level tables, unrestricted vectors over padded references,
flip-flop rounding, the H.263 quantizer and video packets per slice context), reusing the
MPEG-1/2 motion estimation, rate control and DSP. lavfi video sources and declared rawvideo
input encode to raw m4v (`-f m4v`), AVI (FMP4), MP4/MOV/ipod (mp4v with esds) and Matroska
byte-exact with the reference at a fixed `-q:v` and with the default `-b:v` rate control,
`-g`, `-flags +aic/+bitexact/+global_header`, `-threads` and `-aspect`; mpeg4 is also the
default video codec of avi, mp4, mov and matroska in the reference build. B-frames, qpel,
4MV, interlacing, data partitioning, the MPEG quantizer, trellis, RD macroblock decisions,
two-pass and VBV rate control are refused. See
[MPEG-4 Part 2 video encoder](mpeg4-video-encoder.md).
The h263 encoder subclasses that core for baseline H.263 (H.263-1996 without annexes) at
the five standard picture sizes: the H.263v1 picture header, COD/MCBPC/CBPY/MVD macroblocks,
the 8-bit intra DC with its 1..254 clamp, `ff_h263_rl_inter` with the 7+1+6+8 escape,
restricted vectors with `f_code` 1, no flip-flop rounding, the -127..127 coefficient range
and qscale 3 for rate-controlled I pictures. lavfi video sources and declared rawvideo input
encode to raw h263 (`.h263`, the default codec also of `.3gp`/`.3g2`), 3GP/3G2 (`s263`)
and MOV (`h263`) with `d263`, byte-exact with the reference; Native's open-check failures
(picture size, multiple of 4, 2048x1152, B-frames, qpel, interlacing) and the mp4/ipod/psp
tag failure are reproduced with message and status. OBMC, 4MV, mb_info, trellis, RD
macroblock decisions, `-ps`, two-pass and VBV and h263p are refused. See
[H.263 video encoder](h263-video-encoder.md).
The flv (Sorenson Spark) encoder is that encoder with the FLV1 switches of
ff_mpv_encode_init and ff_h263_encode_init (unrestricted vectors with padded references, the
-1023..1023 range, the 16-bit size limit) and flvenc.c's picture header and 7/11-bit
escapes; lavfi and rawvideo input encode to `.flv`/`-f flv` (the flv muxer's default video
codec, FLV_CODECID_H263 tags, onMetaData with videocodecid 2) byte-exact with the reference,
with the open-check failures reproduced. The h263 and flv decoders extend the mpeg4 decoder
with ff_h263_decode_picture_header (H.263v1), ff_flv_decode_picture_header, GOB resync,
ff_h263_decode_mb/h263_decode_block (both escape families) and the droppable and dummy
reference rules; raw H.263 (`h263_probe`, the h263 parser, the decoder's 30000/1001 clock)
and constant-rate FLV1 in FLV decode to rawvideo, framecrc and framemd5 byte-exact with the
reference. H.263+ pictures, Annex D/F/G, size changes, concealment, FLV1 stream copy and
4MV encoding are refused. See [H.263 and FLV1 video](h263-flv-video.md).
The MPEG program stream muxers (mpeg, vob, dvd, svcd, vcd) port mpegenc.c: pack and
system headers (the DVD-Video bounds and the VCD per-stream headers), MPEG-1/MPEG-2 PES
headers with P-STD fields, stuffing and padding, the AC-3 private_stream_1 sub-header, DVD
navigation packs and VOBU alignment, the SVCD/VCD first packs and VCD padding sectors, the
buffer-model scheduler with its SCR bumping, the mux rate estimate and the preload. Encoded
MPEG-1/2 video (with an mp2-encoded WAV input beside it), mp2/mp2fixed and ac3/ac3_fixed
encodes of WAV input and `-c copy` from MPEG-TS (H.264, MPEG audio) and MP2/MP3 files are
byte-exact with the reference, with `-packetsize`, `-muxrate` and `-preload`. The mpegps
demuxer (beyond pcm_dvd-only programs), subtitle/DTS streams, MP4/Matroska inputs and the other muxing options are
refused. See [MPEG program stream muxers](mpegps-muxer.md). pcm_dvd (DVD LPCM, private stream 1
substream 0xa0) is encoded into these muxers and decoded from pcm_dvd-only program streams (a scoped mpeg demuxer),
pcm_bluray into M2TS (the mpegts muxer's m2ts_mode) and decoded back,
and the planar PCM codecs encode to frame/hash listings and decode as forced input decoders, byte-exact with Native on
their scope; see [pcm_dvd, pcm_bluray and planar PCM](pcm-dvd-bluray-planar.md).
The mpeg1video and mpeg2video decoders port mpeg12dec.c, mpeg12.c and the mpegvideo
decoding, motion compensation and reference handling for 4:2:0 frame pictures (I/P/B,
half-pel, MPEG-2 interlaced DCT and field prediction inside frame pictures, alternate
scan, the non-linear quantiser, loaded matrices) with the NEON simple IDCT of the arm64
reference (the C IDCT under `-idct simple`/`-cpuflags 0`). Raw `.m1v`/`.m2v` input
(`mpegvideo_probe`, the mpegvideo parser split) and MPEG video in MPEG-TS and Matroska
decode to rawvideo, framecrc and framemd5 byte-exact with the reference, including the
port's own encoder output. Field pictures, dual-prime, 4:2:2/4:4:4, scalable extensions,
D-pictures, soft telecine, open-GOP starts, error concealment, filters and stream copy
are refused. See [MPEG-1/2 video decoder](mpeg12-video-decoder.md).
The mpeg4 (MPEG-4 Part 2) decoder ports mpeg4videodec.c with the h263dec.c/ituh263dec.c
slice loop, the mpegvideo reconstruction and the H.263 motion compensation for rectangular,
progressive, half-pel 4:2:0 streams: I/P-VOPs, B-VOPs (direct, forward, backward and
interpolated, the colocated 4MV case), 4MV, unrestricted vectors, H.263 and MPEG
quantisation, DC/AC prediction, resync markers, not-coded VOPs, DivX packed B-frames and
the ff_mpeg4_workaround_bugs version detection (the Xvid IDCT, the edge and DC clipping
workarounds). Raw m4v (`mpeg4video_probe`, the mpeg4video parser split) and MPEG-4 tracks
in AVI, MOV/MP4 and Matroska decode to rawvideo, framecrc and framemd5 byte-exact with the
reference, including the port's own encoder output. Quarter-pel, GMC/sprites, interlaced
video, data partitioning/RVLC, the studio profile, raw streams whose clock Native takes
from avformat's frame rate guess, error concealment, filters and stream copy are refused.
See [MPEG-4 Part 2 video decoder](mpeg4-video-decoder.md).
The dvvideo decoder ports dvdec.c, dv.c, dv_profile.c and dvdata.c for every DV profile
(DV25 525/60 4:1:1 and 625/50 4:2:0, DVCPRO25 625/50 4:1:1, DVCPRO50 4:2:2, DVCPRO HD
1080i/720p): the run/level VLC with partial codes, the three-pass video segment decode with
its bit spill and STA concealment, the 2-4-8 IDCT, DV100 field macroblocks and every block
placement. The raw DV demuxer (libavformat/dv.c) adds the embedded 16-bit and 12-bit PCM
audio with its timestamp resynchronisation; `.dv` input decodes to rawvideo, framecrc and
framemd5 (video plus the pcm_s16le audio, with -map and the sync-queue frame limits)
byte-exact with the reference. Stream copy, filters, seeking and profile or aspect changes
mid-stream are refused. See [DV decoder and demuxer](dv.md).
The dvvideo encoder ports dvenc.c for the SD 4:2:0 (PAL DV25) and 4:2:2 (DVCPRO50 NTSC and
PAL) profiles: the vsad interlaced-DCT choice with the 2-4-8 forward DCT, the class and
quant_deadzone rules, the qno search with its coefficient pruning and the three-pass AC spill,
over the NEON or C 8x8 forward DCT. The raw DV muxer (libavformat/dvenc.c) adds the timecode,
recording date and AAUX packs and the shuffled pcm_s16le audio at 48/44.1/32 kHz. Declared
rawvideo (plus an optional s16le input) encodes to `.dv`, framemd5, framecrc and raw packets
byte-exact with the reference; the 4:1:1 and DVCPRO HD profiles, fallback frame rates,
conversions and Native's mid-file muxer sync failures are refused. See
[DV video encoder and the raw DV muxer](dv-encoder-muxer.md).
The VP8 decoder ports the VP8 paths of vp8.c (segmentation with kept maps, loop filter
deltas, token partitions, golden/altref references with sign bias, split motion vectors,
the normal and simple loop filters, six-tap and bilinear prediction, invisible frames),
vp8dsp.c and the VP8 intra predictors, with the 16-bit lane arithmetic of the arm64 NEON
IDCT/WHT. IVF input (ivfdec.c) and WebM/Matroska VP8 tracks decode to rawvideo, framecrc
and framemd5 byte-exact with the reference over libvpx-encoded fixtures and synthesized
streams; VP8 and VP9 stream copy into the ivf muxer (ivfenc.c) matches as well. VP7,
full-range streams, corrupt-stream recovery, size changes, filters and AV1 IVF output are
refused. See [VP8 decoder and IVF](vp8-decoder-ivf.md).
The ProRes decoder ports proresdec.c (the QuickTime slice layout, Rice/exp-Golomb
coefficients over the checked bit reader, int16 scaled matrices, field pictures) and the C
transform of proresdsp.c/simple_idct_template.c at 10 and 12 bits. MOV/MP4 ProRes 422
Proxy/LT/Standard/HQ and 4444/XQ tracks decode to rawvideo, framecrc and framemd5
(yuv422p10le, yuv444p10le, yuv422p12le, yuv444p12le) byte-exact with the reference over
prores_ks/prores_aw fixtures, patched headers and synthesized streams. Alpha planes,
decoder overrides (-flags, -idct), damaged data, single-field frames, filters and clap
cropping are refused. See [ProRes decoder](prores-decoder.md).
The WebP decoder ports the still-image paths of webp.c: the RIFF chunk walk, VP8 lossy
pictures through the VP8 decoder (yuv420p, or yuva420p with raw or VP8L-compressed ALPH
data and its four filters) and VP8L lossless decoding to argb (prefix codes through the
vlc.c tables, meta prefix codes, the colour cache, LZ77 and the predictor, colour,
subtract-green and colour-indexing transforms). The webp_pipe demuxer (img2dec.c with
webp_parser.c) and the image2 demuxer feed it; libwebp-encoded and synthesized fixtures
decode byte-exact with the reference, including decode errors, -xerror and the fallback
parameters of failed pictures. Animated WebP, EXIF, reads of uninitialised frame memory,
format changes, filters and other outputs are refused. See [WebP decoder](webp-decoder.md).
The TIFF decoder ports tiff.c's baseline paths: little- and big-endian IFDs, raw, PackBits
and LZW strips (fill order 2 included), predictor 2, palettes with 1/2/4/8-bit indices and the
generated grey palette, WhiteIsZero, grey 8/12/16-bit, grey with alpha, RGB/RGBA 8/16-bit and
planar layouts, resolutions as the sample aspect ratio, SubIFD thumbnails and Native's statuses
(deflate and LZMA report ENOSYS as in the zlib-less reference); tiled files decode to the untouched
first frame buffer as in Native. tiff_pipe (the whole input as one packet) and the image2 demuxer
feed it. The TIFF encoder ports tiffenc.c with packbits, raw and lzw, dpi and aspect, for the
encoder formats and the layouts the reference negotiates. libtiff-written and synthesized fixtures
and rawvideo encodes are byte-exact with the reference. JPEG, fax, CMYK, YCbCr, DNG, GeoTIFF,
floats, the Orientation under autorotation, later pictures that depend on decoder state or
reused buffers, and deflate encoding are refused. See [TIFF](tiff.md).
The Targa, SGI, Sun Raster and PCX decoders and encoders port targa.c/targaenc.c,
sgidec.c/sgienc.c, sunrast.c/sunrastenc.c and pcx.c/pcxenc.c (RLE and verbatim, every pixel
format of each codec, Targa orientations, interleave and colormaps, SGI 16-bit planes, Sun Raster
colormaps and byte encoding, PCX planar and packed pictures with their DPI as the aspect ratio).
sgi_pipe, sunrast_pipe and pcx_pipe (the whole input as one packet), undeclared `.tga` files and
the image2 demuxer feed the decoders; the encoders take declared rawvideo with the formats the
reference negotiates. Synthesized files and rawvideo encodes are byte-exact with the reference.
Pictures whose Native output shows uninitialised or reused memory, pictures Native consumes
without a frame, PCX odd rows of converted frames and sgi after vflip (Native crashes) are refused.
See [Targa, SGI, Sun Raster and PCX](image-codecs.md).
The DPX decoder and encoder port dpx.c and dpxenc.c for the formats the tree stores: 8-bit gray,
rgb24, rgba and abgr, and 10-bit packed RGB (methods A and B, both byte orders) to and from
gbrp10le, with the Table 3c alignment fallbacks, the aspect ratio and Native's statuses.
dpx_pipe (the whole input as one packet), probed names and the image2 demuxer feed the decoder;
the encoder takes declared rawvideo with the formats the reference negotiates and writes the
creator field unless bitexact. Reference-encoded and synthesized files and rawvideo encodes are
byte-exact with the reference. Pictures dpx.c decodes to 12/16-bit, 10-bit grey/RGBA or YUV
formats, and encodes needing the 16/12-bit encoder formats, are refused. See [DPX](dpx.md).

An IMA WAV ADPCM decoder API now handles mono/stereo 2–5-bit blocks with bounded
owned planar PCM, predictor/index clipping and Native byte-consumption rules.
An actual pinned decoder callback and fresh WAV CLI comparisons cover the finite
Node/workerd scope. Bounded WAV input now connects to PCM/WAV/AIFF/AU/framecrc
CLI output with scoped seeks, clocks, actual sample counts and R2 rollback.
Finite filters/rate/channel conversion now follows Native operation ordering;
general scheduling and broad certification remain unfinished. See
[IMA WAV](ima-wav.md). The non-trellis adpcm_ima_wav encoder writes WAV
(WAVEFORMATEX with wSamplesPerBlock, fact) and frame/hash listings byte-exact with
Native for mono/stereo, several rates and block sizes; see
[adpcm_ima_wav encoder](adpcm-ima-wav-encoder.md). Microsoft ADPCM (adpcm_ms) encodes and
decodes mono/stereo WAV (tag 2 with its coefficient extradata) byte-exact with Native on its scope through the same
paths; see [adpcm_ms](adpcm-ms.md). adpcm_ima_qt (MOV from WAV input, AIFF-C), adpcm_swf (FLV, also its default
codec) and adpcm_yamaha (WAV tag 0x20) encode and decode mono/stereo byte-exact with Native on their scope; see
[adpcm_ima_qt, adpcm_swf and adpcm_yamaha](adpcm-ima-qt-swf-yamaha.md).

A dedicated TTA (True Audio) backend now ports the pinned decoder, encoder,
demuxer and muxer. It decodes .tta to PCM/WAV/AIFF/AU/framecrc through the
shared decoded-audio transform, encodes WAV or raw u8/s16/s24/s32 PCM to .tta,
and stream-copies TTA into TTA. All of these are byte-identical to the pinned
darwin-arm64 reference in the tested scope. Tiny frames that make Native emit
uninitialized bytes, tags, Matroska output and damaged-stream recovery are
refused explicitly. See [TTA](tta.md).

The Linux normal image validation run
[47546497978](https://github.com/yukiharada1228/EdgeFFmpeg/actions/runs/47546497978)
is incomplete. Shard 1 finished with 29,604 passes and 316 byte/checksum
mismatches in BMP bitfields, raw BMP output and packed RGB endian conversion.
Its verified artifact is preserved. The x86 packed-output correction now
matches the captured checksums and diagnostic matrix; fresh complete Linux
acceptance remains open. See [packed RGB x86](packed-rgb-x86.md).

Decoded FLAC now handles retained terminal packets and advisory STREAMINFO
totals through one bounded count/encode pipeline. Parser/decoder clocks are
reconciled at the first reached frame; packed chunk sizes include downstream
conversion width. See [terminal packets](flac-final-packet.md).

Decoded FLAC now applies original pre-seek format clocks to copyts/start_at_zero
and disabling/order variants, independently of accurate sample selection.
Finite Node/R2/launcher compositions include scalar rate conversion, padding,
reframing and frame limits. See [decoded timestamps](flac-decode-timestamps.md).

FLAC packet copy now supports copyts/start_at_zero and disabling/order variants.
The original pre-seek format origin is probed with bounded parser state; input
recording gates and output clock selection use the corresponding Native clocks.
Nonzero-origin Native-remuxed sources supplement ordinary sources on Node/R2
and the real launcher. Decoded timestamp flags have separate evidence above. See
[FLAC copy timestamps](flac-copy-timestamps.md).

FLAC native-file/framecrc packet copy now connects random-access input seeking
to whole-packet start/deadline selection and timestamp offsets without a decoder.
Node/R2/launcher compare the finite scope; source-generation fencing protects
publication. See [FLAC copy seeking](flac-copy-seek.md).

Decoded FLAC input seeking now connects Native byte-position lookup to a fresh
trusted decoder, accurate sample selection and input clock rebasing on random
access sources. Finite filter/rate/time/frame-limit compositions and source
publication fencing are exercised on Node/R2/launcher. Compressed-copy seeking has subsequent scoped evidence; timestamp flags and
broader conformance remain open. See
[FLAC input seek evidence](flac-input-seek.md).

Decoded FLAC now retains negative output-seek PTS offsets and intersects output
recording time, including actual first-frame limits for sub-sample durations.
Known/unknown sample counts, finite filters, rate conversion and remix are
compared on Node/R2/launcher; input seeking and broader conformance remain open.
See [FLAC output seek](flac-output-seek.md).

## PNG automatic input and input rates

PNG accepts automatic signature recognition and explicit png_pipe input while
retaining the accepted source handle. Input `-r` now distinguishes format-level
rate dictionaries from matching decoder stream overrides, with automatic-probe
provenance retained. Copy timestamps and durations rescale into the output
clock instead of receiving synthetic decoder timestamps. Six rate option
orders/selectors cover 12,960 complete output comparisons per Node/workerd
runtime; RAW-to-PNG adds sixty rate comparisons per runtime. Thirty-six real
Node launcher cases and sixteen R2 fault controls supplement this scope.
The auxiliary reference has no png_pipe demuxer, so these comparisons use
image2pipe output equivalence, with explicit timing controls for the automatic
route. They do not prove direct Native auto-probe equivalence. General error policies and production certification
remain incomplete; input seeking/copyts have separate scoped evidence below. See [PNG evidence](png.md). The full unit snapshot passes
3,150 tests with eleven platform exclusions.

PNG output clocks now connect rate/max-rate, synchronization modes and encoder
timebase selection to bounded duplicate/drop/flush processing. Ten clock
profiles add 5,220 complete output comparisons per Node/workerd runtime across
all fifteen wire formats and raw/copy/PNG outputs. Actual Node launcher
verification adds 120 commands; four invalid clock requests per runtime and
twelve R2 publication failures are verified. These use the auxiliary Native
image2pipe equivalent with the same explicit automatic-probe limitation.

PNG output time selection and input durations now compose the same bounded
clock pipeline. Sixteen settings add 8,352 complete Native-equivalent outputs
per Node/workerd runtime, including signed output starts, zero/tiny durations,
streamcopy and RAW-to-PNG. Actual Node launcher checks add 192 commands;
twenty-four invalid-time requests per runtime and twenty-four R2 publication
fault controls pass. PNG input seeking and timestamp-preservation flags have subsequent scoped
evidence below; this remains a scoped compatibility increment.

The real Node launcher now accepts `--png-zlib-wasm` with bounded exact-pin
verification before compilation and media I/O. It connects the trusted zlib
module to PNG encoding. Real CLI comparisons cover 138 complete outputs across
raw/decoded sources, transports, clocks and time selection; module mutation is
rejected even with a cached launcher. See [PNG CLI setup](png.md).

Indexed PAL8 frame APIs now connect palette YUV/alpha ingestion, bicubic resize,
fixed indexed output palettes and checkpointable error diffusion. Node/workerd
match 504 direct output files and 48 four-frame Native commands, including 144
fresh-context continuation variants per runtime. The larger PNG filter change
now has separate scoped evidence below. See
[palette frame evidence](pal8-pixel.md).

Big-endian gray16 frame APIs now preserve source precision through default
bicubic scaling and conversion into ten gray/alpha/8-bit RGB layouts. Node and
workerd each compare 480 complete Native outputs across eight geometries,
16-bit boundaries and scalar/selected-host arithmetic. Three owned-storage,
metadata and preflight groups supplement the byte checks. The larger PNG filter
work is tracked independently of the frame paths below. See [gray16 evidence](gray16-pixel.md).

YA16 frame APIs now preserve independent 16-bit luminance and alpha during
conversion and default bicubic resize into eleven layouts. Node and workerd each
match 968 complete canonical Native outputs across eleven source geometries,
four output sizes, scalar and selected-host arithmetic. Padded ownership, exact
clocks, aspect and allocation/cancellation controls supplement this finite scope.
See [YA16 evidence](ya16-pixel.md). Wide RGB frame support is recorded below; full PNG filter integration
is tracked independently.

RGB48 and RGBA64 frame APIs now preserve wide color/alpha through conversion
and default bicubic resize into thirteen layouts. Node/workerd each compare
2,288 complete canonical Native raw outputs; padded ownership, exact clocks,
aspect and resource guards are covered separately. The broader PNG filter
integration remains tracked independently. See [wide RGB evidence](wide-rgb-pixel.md).

PNG command filters and final output-size scaling now compose all fifteen
wire formats with raw/copy/PNG outputs, output clocks and time selection. The
finite matrix compares 4,194 Native-equivalent commands per Node/R2 runtime;
real Node launchers, preflight controls, R2 publication failures and palette-plan
checkpoint continuation supplement that scope. Direct Native auto-probe parity,
arbitrary filters/metadata and production certification remain unfinished;
input seeking/copyts have subsequent scoped evidence below. See [PNG filter evidence](png-filter.md).

A separate reviewed Darwin PNG seek oracle now enables file and png_pipe
transport without changing the existing references. It characterizes 189 Native
file-input seek/timestamp commands and verifies actual compiled transport support.
PNG runtime input seeking and its reviewed Linux reference are recorded below. See [PNG seek reference](png-seek-reference.md).

PNG input seeking now preserves Native generic parser/index state and composes
copyts/start_at_zero with raw input ranges, clocks, durations and filters. The
reviewed Darwin/Linux file/png_pipe oracles compare 15,138 complete commands per Node/R2 runtime,
with 198 real launcher commands, 24 R2 fault controls and five bounded-seek units.
Linux candidate run 47422258570 passed 1,254 assertions and its source/artifacts
were audited before pin adoption. Full metadata/error/production conformance
remains incomplete. See [PNG seek evidence](png-seek.md).

Linux seek reference candidate tooling now uses an independent static-zlib
recipe, distinct-path binary reproduction, strict runtime identity and temporary
proposal pins restored after testing. Its 1,254-assertion candidate is audited
and the Linux seek pin adopted; normal four-profile confirmation follows.
The four-profile 89-file normal Linux run at f0b7ee3 passed 8,448 tests with
no skips or failures; all 2,774 source entries and twelve auxiliary binaries
were audited. It includes the adopted seek reference but predates later wide
conversions, dynamic PNG and physical-aspect work. The prior 80-file success
and earlier receipts remain preserved.
The newer 105-file run stopped before comparisons because a zlib download did
not match its pin. Bounded strict-digest retries are added; that scope awaits
fresh Linux execution. See
[Linux seek candidate scope](png-seek-linux-reference.md).

YA8 and wide 16-bit gray/alpha/RGB frame input now converts and resizes directly to
indexed/low-color output while preserving full source precision and resumable
error diffusion. Node/workerd each match 2,200 complete Native files and one hundred
four-frame checkpoint commands; complete-plan continuation and resource units
supplement that scope. The missing frame conversion links now also support
the scoped changing-format PNG pipeline; see [PNG reconfiguration](png-dynamic.md)
and [wide low-color evidence](wide-low-color.md). Broader conformance remains open.

## QOI command execution and timed input seeking

QOI commands accept undeclared inputs through a bounded fourteen-byte Native
header probe that retains the accepted source handle. Shared linear video
filters and final output-size scaling now connect raw/decoded QOI input to
rawvideo, QOI and framecrc output. Pixel negotiation includes the filtered
format and final size. Frame/state/intermediate storage is bounded and filter
state is disposed on success or failure. Streamcopy ignores output sizes and
rejects filters before I/O.

Local Node and workerd comparisons add 648 automatically probed outputs,
864 filtered outputs, 528 size-selected outputs and 756 input-rate outputs
per runtime. Input rates preserve distinct explicitly selected/automatically
probed demux timing and matching decoder clocks. Eleven invalid input-rate
requests per runtime match Native refusals. The latest QOI CLI suites pass
321 Node differential/launcher tests, 690 workerd/R2 tests and nineteen unit
controls with no skips/failures. These include 210 new filtered, resized, synchronized, time-selected, input-seek or
timestamp-preserving publication fault controls. Output clocks now compose the shared
CFR/VFR/passthrough and encoder-timebase helpers, with 2,412 successful Native
output comparisons and sixteen invalid clock refusals per runtime. Four typechecks, lint, declarations,
boundaries and capability regeneration pass. Output -ss/-t/-to and input durations add 4,158 successful Native comparisons
and 24 invalid time refusals per runtime, including mixed transfer defaults.
The preceding full unit snapshot passed 3,142 tests with 11 platform exclusions.
The timestamp flag change has scoped QOI verification: copyts/start_at_zero and
last-option-wins compare 3,645 Native outputs per Node/workerd runtime.
Regular-file input seeking adds 3,178 successful Native comparisons and twelve
invalid seek refusals per runtime; shared rawvideo timing regressions pass. Linux jobs are still in progress, and production certification,
timestamp flags, broader error policies/scheduling, patterns and codec/filter support remain
unfinished. See [QOI command evidence](qoi-cli.md).



## Linux PNG probing and QOI seek/timestamp snapshot verified

Normal run `47396948141` passed 2,657 tests across forty-five files with zero
failures/skips at `615a1ac`. Artifact `15878465867` was downloaded and verified
against GitHub ZIP SHA256
`7db71eff9d94a9dbe030674c37ce3fe59639bf06bf3cb112c5c1c3decb9af6d2`.
The raw report, all forty-five test source hashes, clean before/after snapshots,
three committed reference pins, nine auxiliary ELF binaries and static zlib were
audited. Fresh PNG bootstrap and offline reuse passed. Canonical metadata and
runner-recorded binary hashes match their pins; canonical binaries are absent
from this integration artifact. The preceding seek snapshot also passed its
artifact audit: run `47392573567`, 2,073 tests across forty-one files at `a48c86f`.
See `compat/qoi-linux-reference-integration.json` for both identities.

This covers QOI probing/filter/size/rate/time/seek/timestamp changes, shared raw
negative-seek probing and PNG signature/explicit png_pipe transport output
checks against the auxiliary image2pipe reference. It does not establish direct
Native PNG auto-probe parity. Subsequent PNG input rates, output clocks, time
selection and the real Node zlib module loader remain outside this snapshot;
full-project and production conformance are not established.


## Reviewed Linux PNG references and normal setup

The stable candidate run `47369727131` passed 1,059 tests with zero skips/failures
through the normal reference helper. Its nine binaries and static zlib reproduced
at a second workspace/source path. The downloaded artifact and exact proposed
pin files were audited before promoting all three Linux profiles. Darwin pins
and the canonical disabled-zlib reference are unchanged. The 852 contracts
actually observed passing retain their identities and gain Linux applicability.
See `compat/png-reference-review.json` for the bound review record.

Shared verification now serves test helpers, build commands and a new bootstrap
step, with normal CI artifact preparation and executable restoration. Preparation
is separate from the three parallel verification jobs. Local macOS checks pass
1,059 PNG tests and 3,126 unit cases (11 platform exclusions), with types, lint,
boundaries, declaration emission and bootstrap/offline checks. The normal
Linux bootstrap + 39-file PNG/QOI integration run `47375245243` passed 1,462 tests
with no failures/skips at `9834b2d`. Its downloaded ZIP SHA256, raw test report,
39 source files, nine auxiliary binaries and static zlib were audited against
the committed pins. Offline bootstrap reuse passed. The canonical binary hashes
recorded by the runner match their pins; this integration artifact includes only
the canonical metadata, not those binary bytes. See
`compat/png-reference-integration.json`. Later QOI probing/filter/size changes
are outside that snapshot. No full-project or production conformance follows.


## Stable Linux PNG reference validation prepared (historical checkpoint)

The new Linux recipe uses workspace-relative include/link flags with the pinned
static zlib source. The normal verifier retains exact binary, recipe, static-zlib
and runtime-library identities; only the informational host-kernel label is
excluded from metadata equality. A dedicated candidate job builds at two distinct
workspace/source paths, requires all nine binaries and static zlib to match,
and tests 28 source files through the normal helper using reviewable proposal
pins. No Linux pin is promoted by that job.

Local checks pass 64 selected PNG tests and 3,125 unit cases (11 platform cases
not applicable), with complete types, lint, boundaries and workflow parsing.
At that preparation checkpoint, Linux relocation/normal-verifier evidence and
pin promotion were pending. The subsequent review and integration are recorded above. See [reference integration](png-linux-reference.md).


## Declared QOI command execution (historical checkpoint)

QOI packet APIs now connect through public FFmpeg/createMediaBackend and the
real Node launcher. Declared image2pipe/qoi_pipe input decodes, re-encodes or
copies packets; declared rawvideo input encodes QOI. The three output muxers,
zero/finite frame limits, scoped maps/rates, pixel negotiation/conversion and
initial encoder transfer context have complete Native file comparisons.
Full unit checks pass 3,120 cases (11 platform cases not applicable), with
complete type/declaration/lint/boundary checks and capability regeneration.

All 320 scoped tests pass, including 56 actual R2 publication fault controls
and eight real Node launcher cases. Node and workerd each compare 2,832 Native
outputs. Broader probing, patterns, filters/time synchronization, malformed
parity and production conformance remain unfinished. See [QOI commands](qoi-cli.md).

## Linux PNG discovery comparison passed

Run `47360219787` completed 1,053 tests with zero failures/skips. Artifact
`15856215525` was downloaded and its SHA256 verified as
`d721f08a496431e5a6e1495f273a42a0fb4a79d6b1afb08304fcb194a87c95f1`.
All 27 source-bound test files were present; source, canonical/auxiliary
references and pins remained stable. Runtime/tests match main `0c0552a` and
include the split groups and final source-generation controls. This establishes
that auxiliary comparison scope on locked Linux, not full FFmpeg or production
conformance. Formal integration was still pending at that discovery checkpoint; its later
review and setup changes are recorded above.
Historical failed runs remain retained and failed.


## QOI packet codec and finite stream parser (historical checkpoint)

The public codec package now encodes and decodes bounded RGB24/RGBA QOI
packets, including padded input rows, transparent index entries, wrapped
arithmetic and linear transfer tags. The container package frames finite QOI
streams through bounded range reads with exact packet clocks and EOF tails.
Node and actual workerd each compare 336 complete Native packets and decoded
planes. Packet hash/clock checks and actual workerd/R2 generation/cancellation
controls accompany malformed-input, ownership and resource-budget checks.

All 83 scoped tests pass. Full units pass 3,117 cases (11 platform cases not
applicable); complete type checks, declarations, lint, package boundaries and
capability regeneration pass. General QOI frontend timing/filter behavior, automatic probing, image patterns,
malformed parity and production certification remain unfinished. Four capabilities move to partial, with no conformance certification.
See [QOI scope and APIs](qoi.md).

## Linux PNG arithmetic correction

Discovery run `47358827561` completed with 383 passing tests and 24 timeouts,
no skips, unchanged source/reference/pins and all 26 files present. The six
YUV comparisons that previously differed in bytes all completed successfully
with the verified reference arithmetic. The run still failed on timeouts and
is not passing compatibility evidence. The subsequent discovery run `47360219787` passed the split groups and final
image generation checks; its evidence is recorded above. Reviewed Linux auxiliary PNG pins were unmodified at that failed-run checkpoint.


## Image source generation revalidation

PNG and BMP command paths now check the accepted input generation with a
bounded final read before publishing output. Observed changes, short reads,
read failures and cancellation abort staging, including zero-frame output.
The read and output commit remain separate operations. Scoped verification
passes 70 workerd/R2 fault controls, 14 stable Native comparisons, 127 existing
Node command regressions and 3,109 unit tests (11 platform cases not applicable).
See [the generation check scope](image-source-fence.md). Whole-project and
production conformance remain unproven. A subsequent Linux auxiliary PNG
comparison passed 1,053 cases, while formal pin/build/CI integration is still
under validation.


## Scoped PBM streamcopy clocks and time selection

PBM packet copy supports demuxer-specific input seeking, input/output duration,
output seeking and clock selection without decoding or frame synchronization.
Microsecond selection and packet-clock offsets remain separate. Invalid PBM
input rates now preserve Native status 234 before virtual I/O. Scoped checks
pass 66 new tests and 3,109 unit cases (11 platform cases not applicable),
with type checking and lint. The separate Native matrices cover 3,840 time
selection and 3,632 rate/option files per Node and actual local workerd/R2
runtime; four sparse seek cases preserve bounded reads and xerror publication.
See [time selection](pbm-copy-time.md) and [rate selection](pbm-copy-rate.md).

One former streamcopy-rate refusal contract is explicitly migrated to a
contradictory-clock preflight control; all other prior contracts are retained.
The pre-existing whole-project run tests a separate frozen source snapshot.
Full project and production conformance remain unproven.


## Scoped PBM forced decoder rates

The decoded PBM path accepts forced input rates with separate demux and
decoder clocks, single-video stream matching and Native option precedence.
The no-decoded-frame header retains demux timing; all-invalid failures honor
decoder-error-rate precedence. Scoped verification passes 27 tests, covering
1,710 Native files/statuses on Node, 846 on actual local workerd/R2 and six
publication fault controls. Seventy-six prior regression tests, type checking
and lint pass. The isolated full unit run passes 3,109 cases (11 platform
cases not applicable). See [pbm-decoder-rate.md](pbm-decoder-rate.md).

The full project run started before this change remains a separate frozen
snapshot. No compatibility certification or production-runtime claim follows.


The detailed design is the target, not a list of implemented features.

## Full validation on 2026-12-04: failed snapshot retained

Run `2026-12-04T08-58-04.363Z-287a8599-1e97-4634-b31f-da179d11b9b8`
finished with unchanged source and reference snapshots. Unit tests passed 3,100
cases (11 platform cases not applicable), integration 2,081, differential 1,646
with one failure (24 not applicable), and Workers 1,207 with five failures.
All other required gates and the five reviewed FATE profiles passed. This run
remains failed; subsequent focused checks do not change its historical result.

The differential failure was the shuffleplanes stored-format list missing six
formats implemented after that expectation. The original source/map comparisons
remain; additional six-format Native and workerd/R2 evidence accompanies the
expectation migration. The five Workers failures were exact physical-read counts
that omitted output-selection preroll. Two source frames now run through filters
before output selection so scaler/dither history is retained. Native output
bytes and timestamp anchors remain unchanged; the updated runtime file passes
all 94 tests.

The isolated PBM input-seek implementation and its Native SDK oracle are
documented in [pbm-input-seek.md](pbm-input-seek.md). Its final `npm run check`
passes 3,104 unit cases in 295 files, with 11 platform cases not applicable,
plus type/declaration/lint/boundary gates. All 251 previous PBM timing,
synchronization, recovery and error-rate tests pass again. These are scoped
development checks; a fresh combined project report is still required.

Project status remains 239 partial and 2,260 unimplemented capabilities, with
zero complete conformance certifications. Toolchain reproducibility, canonical
Linux and production Cloudflare evidence, general resource measurements and
the unported FATE definitions remain unfinished.

## Historical complete validation: v35 passed

The full local run finished on 2026-11-22 at 17:58:38 UTC. All 1,242 tests
passed with zero failures or skips: 565 unit, 84 integration, 358 differential
and 235 Workers tests. All 624 scoped comparison contracts, 14 required gates
and five reviewed FATE profiles passed. Raw suite results, log hashes,
source/reference snapshots, contract matching and FATE provenance were audited
against the terminal report. The tested source SHA is
`a82b92caff2865e3b0680ee97415998b46b483b21484a42cc9c06c478267daf5`;
report SHA is `1f363d4ebfe5caefef17d7bab105f74323ecc1903c223a4e080198ef42ebbeb0`.
Later FLAC parser implementation changes are outside that frozen snapshot; a fresh
combined validation is pending.

v33 and v34 remain failed historical runs. v35 includes the bounded Native
matrix execution, all thirteen default channel layouts and the small R2 output
staging allocation; no original comparison matrix or explicit deadline was
removed or relaxed. Passing development validation does not certify complete
compatibility: 2,334 capability entries remain unimplemented and 165 partial,
with zero conformant/bitexact certifications. Canonical Linux, production
Cloudflare, aggregate resource and project-wide license verification remain open.

A separate private FLAC demux prototype passed actual local workerd testing
without Node compatibility: 699 case checks (678 accepted and 21 expected
picture-metadata rejections), 1,815 encoded-audio packet byte comparisons,
66 attached-image byte comparisons, 405 tag maps, 126 chapter comparisons and
seven controls. Audio evidence includes 1,299 comparisons with full-input
Native packet oracles and 516 using Native packets of identical encoded audio.
Picture-corpus packet timestamps were not probed. The earlier baseline also
retains its 273 executions and 1,005 byte/PTS/DTS/duration comparisons.

A separate workerd streaming fixture also verifies the legacy 24-bit picture
size workaround with a 16MiB continuation. Default and explode modes each
produce 16,777,274 image bytes with the exact Native SHA256, preserving the
audio packets and offset. Core-owned buffers peak at 64KiB and return to zero
on completion or consumer cancellation; strict+explode fails as expected.
The generated VFS input matches the Native file hash. Six additional cases
also pass through the public R2 adapter with an actual local Miniflare R2
binding: matching large outputs, strict+explode rejection, consumer cancellation,
changed content and same-content generation replacement. Both replacement
controls reject stale reads, and the test object is removed afterward. Host
fixture setup buffers the upload outside the processing Worker. Production R2
remains unverified.

A later private parser-intake path reproduces FIFO growth, the ten-header
threshold, draining and signed parser offsets. Node VFS tests match 1,209 packet
payloads and 52,068 parser calls across 86 finite clean/malformed conditions.
Actual workerd/local R2 tests pass 22 intake cases and seven metadata-pipeline
cases, including cancellation, input replacement and same-content generation
changes. For the pinned large truncated-picture input, strict without explode
now matches Native's zero pictures and zero audio packets; the other three
policies retain their expected outputs or rejection. This verifies that input,
not general strict-policy or full AVIO/probe scheduling equivalence. Core-owned
buffers peak at 65,570 bytes for the intake/payload fixture and 64KiB for the
metadata/picture pipeline, with all owned buffers released afterward.

Selected prototype components have since been promoted to public FLAC APIs,
as described below. A FLAC registry/CLI route remains unimplemented. Image
pixel decoding, complete malformed-input policy/diagnostics and general codec
compatibility remain open. Fixture transport, returned strings/objects,
provider, response and R2-service buffers are outside Core owned accounting; no
aggregate Worker peak-memory claim follows.

## Public FLAC parser integration after v35

The public avcodec package now exports `parseFlacHeaderCandidate`,
`createFlacDescriptorParser` and `updateFlacCrc16`. The containers package exports
`openFlacPacketRanges`, `readFlacPacketChunks`, `readFlacMetadata` and
`openFlacDemux`. These compose bounded frame parsing, metadata, encoded pictures
and sample timestamp fill-in. They do not register a FLAC decoder or CLI route.
General metadata, AVIO, timestamp and malformed-input behavior remain partial. The metadata foundation reads STREAMINFO and immutable block
descriptors, with a trusted extension callback for later payload handlers.
Unhandled picture blocks stop directory traversal and leave effective/audio
offsets unknown; comments, seek tables and cue sheets remain unvalidated unless
a trusted handler explicitly validates them.

Fresh pinned Native generation matched 86 cases, 1,209 packets and 52,068 parser
calls. The initial public integration passed 15 scoped tests, including actual
local R2/workerd cases, plus typecheck, declarations, lint and boundaries.
These results precede subsequent descriptor-validation and cancellation fixes;
validation of those changes is recorded separately. Three scoped comparison
contracts were added. The full v35 result above remains historical.

A locally installed dynamic workflow now uses the installed Codex CLI rather
than the SDK-bundled executable. Its first review completed seven real agent
calls without failure. Independent verification confirmed checkpoint cancellation
and caller-supplied descriptor validation gaps; a reported scoring-order
mismatch was rejected. Implementation work is divided by owned files, with
review and validation after each batch. Descriptor and cancellation fixes passed
56 scoped tests, including the existing Native parser corpus and actual local
R2/workerd test; typecheck, declarations, lint and boundaries passed. The
metadata foundation now passes 48 unit tests. Combined FLAC validation passes
106 tests in eight files, including the parser corpus, 18 clean Native metadata
inputs over 54 Node short-read comparisons and 36 actual local R2/workerd
comparisons plus two metadata cancellation controls. All owned scratch bytes
return to zero; provider buffers and runtime overhead remain outside this count.
Final typecheck, declarations, lint and boundaries pass. A continuation-budget
regression found during review is covered by an added boundary test. These
checks do not establish general malformed metadata or picture-payload parity.
Full combined project validation has not yet been rerun. Workflow completion is not media compatibility
certification.

## Four-way FLAC implementation wave

A dynamic workflow ran four writers in parallel for comments, chapters,
channel masks and pictures, followed by independent reviews and dependent
public demux integration. A second two-writer repair stage addressed mutable
caller policy, effective pending-packet limits and internal Base64 buffers.
The wave used 11 real agent calls with no backend failures. Passing execution
status is separate from review approval and media compatibility evidence.

The public demux now composes ordered tag dictionaries, comment chapters,
provisional layouts and ordered encoded attached pictures. It uses the actual
parser schedule for strict-picture behavior, preserves advertised versus
effective metadata ends and requires explicit close. Base64 pictures decode
synchronously into Core-owned scratch; external provider buffers remain
separately identified. A total continuation-budget regression rejects before
reading an over-budget image span.

Final scoped validation passed 196 tests in 17 files, with no failures or skips.
All four type configurations, declarations, lint and package boundaries pass.
Node comparisons include eight clean inputs under three short-read schedules
and 47 metadata conditions. Actual local R2/workerd comparisons cover 132
finite Native picture/comment/chapter/mask cases. A compact 16MiB picture
continuation fixture additionally matches four Native policies, including
image/audio hashes, audio PTS/DTS/duration and physical source offsets, plus
consumer cancellation. Maximum Core-owned buffers are bounded at 65,570 bytes
in that fixture and return to zero. Host upload, provider/response buffers,
strings/objects and runtime overhead are excluded; no aggregate heap or
production deployment claim follows.

Full-project validation has not yet been rerun after these changes; v35 remains
historical. New scoped contracts bring the comparison catalog to 633 entries,
without changing capability certifications. SEEKTABLE/CUESHEET, general AVIO,
seek/wrap/nofillin/igndts, decoder/encoder, muxing and CLI integration remain
separate work. These finite comparisons do not certify full FLAC compatibility.

## Current foundation

- npm workspaces, strict TypeScript, Vitest and baseline GitHub Actions.
- Official FFmpeg mirror submodule pinned to the peeled n9.0.2 commit.
- Reference lock, explicit configure flags and source-integrity checked build command.
- Capability extraction records original listings, platform, compiler and binary hashes. The local manifest has 2,499 entries, with 165 marked partial across finite audio/rawvideo, pixel/sample formats and selected audio/video filters. No full conformance is certified.
- Native timestamp differential test: three frame rates, eight frame timestamps each.
- FATE inventory: 2,227 explicit CMD definitions tracked; five reviewed cases (PCM layout, asetrate, both asetnsamples padding modes and apad) now execute separately with the original native FATE helper and an adapted Edge executor. This does not include generated Make targets.
- Linux reference build/extraction/differential CI configured; remote execution is not yet verified.
- An [isolated Docker build](linux-reference.md) pins a Linux x86_64 image digest and preserves the host oracle. This supplies an additional reference for platform comparisons; reproducible binary identity and Linux conformance are not yet verified.
- The first Linux x86_64 build completed locally under QEMU. In 140 inverse-pixel cases, all explicit scalar outputs matched, while 24 native-default outputs differed; MMXEXT-disabled diagnostic controls removed those differences. Inline MMXEXT remains enabled despite disabling external x86 assembly. Default Linux pixel arithmetic is incomplete; the fixture and scope are recorded in [Linux reference evidence](linux-reference.md).
- An explicit portable `x86_64` inverse profile now models the fixed Linux default MMXEXT packed paths, approximate chroma selection, signed multiply-high rounding and final-two-row C fallback. Fresh expanded comparisons passed 560 default and 560 scalar raw cases, with native fixtures, actual launcher and bounded local workerd coverage. Default profile selection, multi-frame/time/framecrc Linux differential conformance and full reference CI remain incomplete.
- A subsequent Linux experiment passed all 4,480 two-frame comparisons across default/scalar arithmetic, full/output-time selection and raw/framecrc, with a stable oracle. Locked hashes now drive a 4,480-case portable integration regression. `reference:probe:linux-time` supports preparation, validation, native execution and finalization as separate stages. General seek/time/rate conformance, the API default profile and full remote reference CI remain incomplete.
- On 2026-11-20, `npm run check` passed in the pinned Linux x86_64 container under local QEMU emulation: all four TypeScript configurations, ESLint, package boundaries and 194 unit tests. This is local foundation evidence, not remote CI or native differential conformance; see `.build/linux-x64/foundation.log` and `foundation-result.json`.
- Local Linux x86_64/QEMU workerd tests passed all 72 cases with an explicit 30-second harness timeout. The ordinary 5-second invocation first produced 69 passes and three timeouts (initial R2 read, multipart upload and conditional publication); both logs are retained in `.build/linux-x64/`. Assertions and numeric profiles were unchanged. This diagnostic does not establish the ordinary CI timing gate or production Workers conformance.
- Native-dependent inverse comparisons now validate the reference artifact, lock and flags before choosing its explicit arithmetic profile. Unknown target profiles fail explicitly; native default CPU options remain unchanged. All 26 integration tests passed against the Linux oracle under QEMU with a 30-second diagnostic harness timeout. This is separate from an ordinary remote CI timing gate; logs and provenance are in `.build/linux-x64/integration-profile*`.
- Native-dependent integration tests run inside the reference job's compatibility report, after `reference:build`; foundation runs the reference-independent checks only. Current inverse pixel comparisons include AArch64-specific arithmetic and a locally pinned instability fixture, so a passing macOS report does not establish Linux x86_64 conformance.
- Rational arithmetic, bigint timestamp rescaling, packet/frame contracts.
- CLI parser subset preserving file option order and input/output scopes.
- Runtime-independent VFS contracts and explicit allocation accounting/cancellation.
- Reservation-based bounded packet queue: reserve capacity before producing data, bounded payload-free producer waiters, ordered delivery, cancellation cleanup and early-consumer-exit cleanup.
- [Finite audio container mutation checks](container-fuzz.md): 3,306 reproducible WAV/AIFF/AU parser runs bound physical reads, short reads, packet output and read-operation counts; 27 cancellation scenarios retain the abort reason. Coverage-guided fuzzing and CPU/heap watchdogs remain incomplete.
- Package boundary inspection using the TypeScript AST: imports/re-exports/type imports/dynamic imports, declared dependencies, public workspace entry points, relative escapes and dependency cycles.

## Compatibility evidence

The integrated streamcopy/signed-video-time report completed on 2026-11-21 at
08:36:35 UTC with 946 passing tests (489 unit, 50 integration, 238 differential
and 169 local workerd), all 410 scoped contracts and all 14 report gates passing.
Both source and reference snapshots remained stable. The archived run is
`.build/evidence/2026-11-21T07-59-00.432Z-e9de5cf2-76a8-4af6-9a34-e9194e55eeec/`.
Its `compatibilityCertified` field remains false. This report predates the later
copyts/default-sync integration; a fresh full report is required for that source.

The actor-backend package migration is now integrated as the explicit
`createTimedVideoBackend` API, with the portable event codec in avformat and generic
R2 spooling in storage-r2. Existing backend factories retain their behavior.
The canonical corpus adds 1,134 Native framecrc outputs for fourteen formats,
twenty-seven crop/aspect/scale/chain configurations and frame limits 0/1/4, compared
through public packages on Node and local workerd/R2. Eleven injected VFS outcomes
verify publication accounting and disposal on both runtimes. The 946-test report
above covers the actor, simple-video and option-order integrations. Earlier staging artifacts remain in `.build/promotions/`; they are development history.
Ordinary `-vf`/`-filter` video options and scoped automatic/present numeric stream
maps are now integrated. Input metadata handles are acquired once and retained for
source-generation checks. The 1,369-job canonical Native corpus covers option/time
scopes and 720 repeated-PTS duration jobs; 42 selector boundaries include base-zero
indices and signed32 narrowing. The deadline limiter now waits for an actual frame
outside the limit, retaining equal-PTS frames still within the duration. Existing
unit/integration staging evidence preceded this integration; the 946-test report
above covers the ordinary CLI path. Later changes require their own fresh report.
See [timed video backend scope](timed-video-backend.md). Distributed recovery,
full CPU/heap enforcement, production runtime and project-wide license certification
remain unfinished.

- Automated development report with separate capability states, scoped native contracts, suite outcomes and known differences.
- Source snapshots, per-command/test hashes and before/after native artifact checks prevent stale evidence from passing.
- Reference extraction validates source/build lock, configure flags and ffmpeg/ffprobe artifact hashes.
- Fresh per-run evidence and failure reports are uploaded by reference CI; full compatibility is never inferred from passing development checks.
- See [report semantics](compatibility-report.md). Reproducible toolchain pinning and production verification remain incomplete.

## Container foundation

- Partial finite RIFF/WAVE PCM demux, including integer/float PCM and standard extensible subtypes.
- Bounded range reads, unknown-chunk skipping, sample timestamps and exact sample seeks.
- Finite PCM WAV mux with known sample count, bounded writes, contiguous timestamp validation, backpressure and output commit/abort handling.
- Native differential coverage for six encodings, including reading EdgeFFmpeg output back through native FFmpeg; workerd/R2 read and small-sink remux tests.
- See [WAV support](wav-support.md) for tested scope and known differences.

## PCM codec foundation

- Six packed PCM decoder/encoder pairs; four integer depths support direct depth conversion without dither.
- Floating same-format payload preservation plus scoped scalar cross-format conversion are implemented through swresample.
- All 36 PCM format pairs match native scalar-dispatch fixtures; default SIMD and exceptional-value gaps remain explicit. See [sample format conversion](sample-format-conversion.md).
- Explicit per-buffer allocation bounds and cooperative cancellation.
- Native comparison for 16 integer conversion pairs and both float precisions; all six pairs exercised in workerd.
- WAV CLI encoding and R2-backed integer conversion are available; see [PCM scope](pcm-support.md).

## CLI execution foundation

- Core FFmpeg.exec with explicit backend injection, cancellation, structured results and preserved failure causes.
- WAV backend supports the documented single-input/single-output PCM stream-copy and explicit PCM encoding argv subset.
- Unsupported options fail before I/O; default/-n/-y output policy is passed per transaction.
- Development CLI launcher runs the same TypeScript implementation with no native fallback.
- Native six-codec comparison and workerd execution tests cover the frontend path.
- See [CLI execution scope](cli-execution.md); general stream selection, compressed encoding and graph scheduling remain unimplemented.

## ffprobe entry point

- `FFprobe` (library) and `npm run ffprobe` (Node) reproduce Native `-show_streams`/`-show_format` stdout byte for byte with the default, compact, csv, flat, ini, json and xml writers (every private option, each writer's escaping) and `-show_entries` selections (implied program/stream-group sections, MPEG-TS program fields) for WAV, FLAC, raw PCM, Matroska audio, MP4/MOV (H.264, AAC-LC, MP3 and QuickTime PCM tracks), MPEG-TS (analysed H.264/MPEG-audio programs) and MP3, with Native exit statuses and error lines.
- Image pipes, MP4 side data and user metadata, QuickTime version-1 sound descriptions, frame listings and selections implying frame, chapter, error, version or pixel-format sections, MPEG-TS program tags, `-read_intervals`, `-show_data`/`-show_data_hash`, the string validation writer options and the mermaid writers are refused. See [ffprobe entry point](ffprobe.md).

## Raw PCM foundation

- Six finite headerless input/output formats with explicit CLI rate/channel declarations.
- WAV/raw default codec selection; input defaults 44100 Hz/mono and validated unchanged output declarations.
- Native six-by-six matrix, channel metadata, copy and timing comparisons; workerd/R2 filtered raw output.
- createMediaBackend is the current factory; createWavBackend remains an alias.
- See [raw PCM scope](raw-pcm.md); live streams, resampling/general remix and full probing remain incomplete.

## Audio filter foundation

- Bounded packed audio chains with anull and constant numeric/dB volume.
- Fixed/float/double precision, Q8 rounding and clipping, bounded linear-chain format negotiation, operator ordering, metadata preservation and explicit unsupported-option checks.
- Native exact-PCM comparison for 288 source/target/chain combinations; dB uses a declared numerical tolerance.
- Scoped scalar clipping now accepts finite magnitude <= 32768 for ordinary amplification.
- R2 persistence and late failure cleanup are tested; see [filter scope](audio-filters.md).

## PCM time-selection foundation

- Integer-microsecond decimal/clock/unit parsing with bigint arithmetic.
- Input/output -ss/-t/-to, scope/precedence, sample rebasing and known output length.
- Native packet-bound copy selection independent of physical read-buffer size.
- Differential coverage at 10/8000/44100 Hz and a workerd/R2 timing test.
- Input seeking at/beyond EOF remains explicitly unsupported; native buffered fallback is recorded as a diagnostic gap. See [time semantics](time-selection.md).

## Local filesystem foundation

- Node-only adapter with bounded bigint-offset reads and input snapshot validation.
- Staged sequential writes with no-clobber publication by default, explicit overwrite, commit/abort state handling and published-cleanup error reporting.
- Seven real-filesystem integration tests; native WAV differential tests use actual adapter input/output files.
- Dedicated Node typecheck keeps Node globals out of Core/Workers checks.
- See [Node filesystem semantics](node-filesystem.md), including filesystem trust and crash-durability limits.

## Registry and graph planning

- Immutable feature metadata registry with explicit runtime support and typed resolution failures.
- Structural single-worker graph planning: typed pads, required connections, topological order, cycle checks, memory lower bounds and aggregate queue slot limits.
- Operator traits for future distribution/checkpoint decisions; no distribution or execution guarantee is inferred from metadata.
- Compatibility status claims require test references; registration does not verify those references.
- General CLI-to-graph planning, stream selection, format negotiation and executable graph operators remain unimplemented. The WAV backend uses a direct sequential copy/PCM conversion path with scoped time selection.

## Cloudflare foundation

- Per-execution runtime adapter with Core filesystem and allocation context.
- R2 VFS with opt-in staged output: explicit mounts, bounded range reads, ETag conditions and generation validation.
- Traversal rejection, cancellation boundaries and EOF behavior.
- Local workerd integration tests include packet backpressure, graph planning and staged R2 media execution. Wrangler dry-run bundle succeeds.
- Generated binding types; dedicated Workers typecheck excludes DOM/Node globals.
- Compatibility date 2026-11-18 matches the installed workerd release. Miniflare is pinned to the same prerelease as Wrangler (the npm latest tag currently points to an older release).
- Staged Multipart output with explicit writable mounts, conditional publication, abort and transaction-marker recovery is implemented; see [R2 output](r2-output.md).
- Read-ahead/cache, checksum verification, automatic crash recovery and random-access output remain unimplemented.
- Runtime checkpoint currently checks cancellation only; it does not serialize state or observe CPU time.
- No deployed Cloudflare resources were created.

## Remaining Phase 0 / first development change set

- Reproducible Linux reference environment, compiler and build artifact pinning.
- Expand capability parser validation beyond current representative fixtures and real listing smoke checks.
- Expand FATE execution beyond the four reviewed generated-PCM cases and pin external dataset hashes. Explicit CMD inventory is available; generated targets remain unresolved.
- Full conformance CI gates. Package boundary checks and ESLint (including floating promises) now run in foundation CI.
- Production Cloudflare verification. Local workerd integration tests cover R2 reads and Core allocation accounting; they do not prove production limits or codec support.

## Remaining Phase 1

- Full CLI option catalog and semantics, stream selection and CLI-to-graph execution planning. Structural graph validation is implemented.
- Executable operator registries, frame ownership lifecycle and media-graph scheduling. Metadata registry is implemented. Queue backpressure is implemented as a primitive.
- CPU-time observation and aggregate packet budget enforcement across scheduler queues. Individual queues enforce their explicit capacity.
- Writable random-access files and complete crash/job-state recovery. Local Node and R2 staged sequential output are implemented.

Allocation accounting covers owned buffers only. Releasing a buffer relinquishes ownership; callers must stop using it. This does not prove JavaScript/Wasm peak memory bounds. CPU limits and aggregate cross-queue packet limits remain contracts until their scheduler is implemented.

Partial PCM codec execution and WAV CLI conversion are implemented as scoped above. Compressed codec execution, general filter graphs and general transcoding remain unimplemented. Default resampling is partial as documented below. No native reference result is sufficient to claim Workers compatibility.

## Packet checksum output

`@edge-ffmpeg/containers` exports `muxFrameCrc` for one PCM audio stream.
It preserves supplied packets or incrementally regroups contiguous PCM chunks
without allocating a whole native packet. The CLI supports `-f framecrc`,
default PCM16, twenty explicit linear/companded PCM encoders and copy. Scoped `-bitexact` or output
`-fflags +bitexact` omits the software header; default output identifies
EdgeFFmpeg. Input-only bitexact does not affect the output header.

Native comparisons cover packet checksums, time selection, copy/encode seek
PTS differences, bounded I/O, WAV/raw input, constant volume, default encoder
and channel-layout descriptions. Workerd tests exercise the container API and
CLI with eight-byte buffers. Side data, extradata, video, general stream layouts
and FATE execution remain pending. Capability status remains partial.


## Layout guessing and first FATE execution

The PCM input frontend accepts nonnegative `-guess_layout_max` thresholds.
It preserves an explicitly unknown layout when guessing is disabled, including
raw PCM counts above two. Framecrc describes such streams as `N channels` and
frames carry the unknown layout through filtering/encoding. Explicit WAV masks
are preserved. Negative thresholds and general channel remix remain unsupported.

`npm run fate:run` executes the reviewed `fate-unknown_layout-pcm` definition,
verifies generated input and original native FATE results, and compares Edge
output byte for byte plus the upstream expected MD5. See [execution scope and
adaptations](fate-execution.md). The asetrate framecrc definition also executes; other definitions remain unexecuted.


Fixed volume supports nonnegative gain through 65535 (negative fixed gain is
muted), with larger native overflow profiles explicitly pending. The CLI now
checks float-to-integer conversions inside mixed chains, not only at output.
See [audio filter scope](audio-filters.md) for format negotiation and evidence.


## PCM output frame counts

Scoped output `-frames:a` and matching single-stream aliases now limit native
semantic PCM packet counts, independently of I/O chunk sizes. The calculation
shares seek/re-encode/copy boundary information with framecrc. Decimal signed
int64 values are parsed with bigint; zero is empty and negative is unlimited.
See [frame-count scope and evidence](frame-limits.md).


## Rate reinterpretation and second FATE helper

`asetrate` changes playback rate/time base without changing PCM samples. The
single-stream backend applies input/output time options in their respective
rates and preserves native input packet framing for `-frames:a`. See
[asetrate scope](asetrate.md). General resampler options remain incomplete; scoped default resampling is described below.

Reviewed FATE execution now covers both md5 and framecrc helpers. Profiles are
registered in `compat/fate/profiles.json`; all registered cases must pass fresh
provenance/expected-output checks. `fate-filter-asetrate` uses its original
pinned generated WAV, native Make target and complete upstream text reference.


## Stateful streaming filter path

`AudioFilterChain.process` and `reframeAudio` now execute asetnsamples FIFOs with
bounded frames, per-execution state, backpressure, owned output and sample PTS.
The CLI plans padding counts and applies output timing/packet limits after these
filters. Stateless chains continue to use direct seek optimizations. See
[streaming scope](asetnsamples.md). General graph scheduling, checkpointing and
aggregate memory observation remain incomplete.

Reviewed FATE execution includes pad/nopad asetnsamples cases, bringing the
required profile count to four. Other explicit definitions remain unexecuted.


## Aggregate PCM payload planning

The sequential backend now preflights simultaneous payload reservations, counts
FIFO/conversion/handoff work and reduces physical packet sizes to fit the
configured policy. Fixed-work excess fails before data reads or output creation.
The exported plan has explicit components and scope. See [memory planning](pcm-memory-planning.md).
This extends per-buffer checks; heap/GC, external adaptor buffers, dynamic
allocator integration and actual peak resident-memory observation remain pending.


## G.711 companding

A-law/mu-law codecs, raw formats and finite WAV tags/fact metadata are implemented
in the existing single-stream path. Native/workerd tests cover every codeword
and signed16 encoder value, plus linear/companded CLI conversions and native
WAV interoperability. See [G.711 scope](g711.md). General compressed audio,
resampling and production conformance remain incomplete.


## PCM representation coverage

Twelve more wire representations add signed8, unsigned16/24/32 and big-endian
integer/float PCM. The raw/codec path now supports twenty formats. Byte-order
operations preserve same-precision floating payload bits. WAV keeps its separate
eight-codec allowlist and rejects unsupported representations before output.
See [representation scope](pcm-representations.md) for domain and runtime evidence.


## AIFF/AIFC container path

The frontend now detects WAV/AIFF magic independently of extension, supports
nine AIFF/AIFC codec tags and uses the native AIFF 4096-byte demux packet profile
for time/frame planning. Known sizes, integer extended rates, sound offsets,
selected layouts and staged output are implemented. See [AIFF scope](aiff-support.md)
for complete-file native comparisons, EOF seek behavior and workerd/R2 evidence.
The overall container registry and graph planner remain partial.

## Mono/stereo remix

Canonical one/two-channel conversion now runs after audio filters across supported raw, WAV, AIFF and framecrc output. Fixed16 and explicit separate/fused floating arithmetic profiles have native differential and local workerd coverage. General matrices, resampling and canonical-platform certification remain incomplete. See [scope and evidence](channel-remix.md).

## AU container

Eight PCM/G.711 AU encodings now support finite bounded reading, annotation skipping, sequential known-size output, auto-detection and CLI time/copy/filter integration. Whole-file, decoded-sample, packet timing and local workerd/R2 evidence is described in [AU scope](au-support.md). Malformed length equivalence, ADPCM, metadata and live streams remain incomplete.

## Resampling core

An independent default Kaiser FIR now resamples packed s16/flt/dbl streams with bounded state, exact rational phases, reflected boundaries, short-input draining and bigint PTS. Six-rate-pair and 480 short-input native numerical comparisons, partition invariance, resource checks and local workerd evidence are documented in [resampling scope](resampling.md). CLI output -ar now accepts all supported PCM/G.711 inputs into supported PCM/G.711 encoders through the selected s16/flt/dbl processing path, including phase interpolation fallback and transformed mux counts. Non-default internal formats and full resampler options remain outstanding for this core. The explicit aresample filter has since been added on a separate byte-exact swr port (see [aresample](aresample.md)); it is partial, not certified.

Float FIR coefficient/history storage uses four-byte elements and precision-preserving filters. Native numerical coverage includes 320 raw representation/output combinations and 18 filter/time profiles; local workerd/R2 covers G.711-to-floating AU. Float fixture tolerance is 1e-6, while existing double-to-double fixtures retain 2e-12. Supported linear mixed-format filter placement is now integrated; complex graph placement remains incomplete.

Fixed signed16 FIR now has strict native byte comparisons for quantization, clipping, interpolation, short streams and full-domain input streams. The CLI selects native default internal precision, supports all twenty raw output representations, and has 1600 matrix plus 156 integer container/timing cases. Fixed integer volume is accepted when it preserves source format. Workerd/R2 verifies unsigned8-to-default-signed16 WAV. See [complete scope and tolerances](resampling.md).

Mixed-precision resampling placement now has an immutable filter-chain `rateBoundary` planning API. Seven pinned-native graph-diagnostic comparisons verify the insertion destination, formats and rates across volume precision transitions and asetrate constraints. The CLI now executes this plan with bounded insertion, per-boundary FIR precision, ordered sample-count propagation and negotiated format conversion. A 120-case execution matrix and local workerd impulse/FIFO case verify the supported scope. Complex graphs and combined channel remix remain incomplete.

Mixed-format draining now has an additional 216 native differential cases covering one-sample input, stereo, multiple asetrate constraints and FIFO placement on both sides of precision changes. Iterator lifecycle tests prove input closes on inserted conversion failure or early consumer termination.

## aformat

Singleton packed sample-format constraints now integrate with fixed/float/double volume negotiation, FIFO, asetrate and CLI resampling. Native 96-case numerical and 50-case byte-exact framecrc evidence, unit limits/ownership and local workerd scope are described in [aformat support](aformat.md). Lists, planar formats, rate/layout constraints and full filter compatibility remain incomplete.

## Planar conversion core

The sample converter now supports u8p/s16p/s32p/fltp/dblp, single-pass layout/precision conversion and total-plane allocation budgets. Native 300-variant byte comparisons, ownership/payload/validation checks and local workerd conversion/linear-PCM encoding are documented in [planar audio](planar-audio.md). Filters, FIR, rematrix and CLI planar negotiation remain incomplete.

G.711 now directly encodes signed16 planar channels without repacking scratch. Six native full-domain/multichannel comparisons and local workerd verify output bytes, ordering and bigint PTS; malformed plane checks and output-only allocation budgets have unit coverage.

The standalone audio FIFO now handles planar frames directly, with aggregate input/output budgets, per-channel padding, exact bigint PTS and fresh output storage. Thirty native cases under three input partitions plus local workerd and lifecycle/error tests verify this scope. General planar filter graphs and CLI negotiation remain incomplete.

The FIR library now reads s16p/fltp/dblp planes directly and emits owned planar output without interleaving scratch. Native 54-case/162-partition comparisons and local workerd verify counts, per-channel values and precision-specific tolerances. CLI planar negotiation and general filter/rematrix support remain incomplete.

Mono/stereo rematrix now accepts all packed/planar precision combinations. Two hundred strict native variants verify packing-independent internal precision, channel order and destination normalization. Unit ownership/rounding/budget checks and local workerd planar downmix/upmix cover the library scope; general multichannel and combined rate/channel conversion remain incomplete.

Linear filter execution now accepts planar input, preserving layout through metadata-only operators and FIFO, and converting to packed precision for volume or packed aformat. Ninety strict native chain cases, validation/ownership unit checks and local workerd cover the library path. CLI planar constraints and global negotiation remain incomplete.

CLI singleton planar aformat constraints now connect the planar building blocks across filters, FIFO, encoding and scoped automatic resampling. All-plane trim fixes channel slicing for timed planar output. Another 168 native rate cases, 50 exact framecrc cases and a workerd 141-sample packing-dependent rate-placement fixture verify the scope. General format preference lists and complex graph negotiation remain incomplete.

## Audio FATE candidate audit

A source-verified static audit now classifies all 79 explicit audio-filter FATE definitions against the current compiler and records unsupported dependencies and review requirements. It retains unsupported operators such as aperms=random rather than adapting them away. The compatibility pipeline runs the audit independently of execution; the reviewed executed FATE count remains four. See [audit scope](fate-audio-candidates.md).

## Finite audio padding

A standalone padAudio API now appends finite silence using bounded packed/planar packets, preserving input packet boundaries and bigint timestamps. Ninety native packet/checksum cases plus resource/lifecycle checks and local workerd cover the core. CLI apad and the original fate-filter-apad target are connected as described below. See [padding scope](audio-padding.md).

Finite CLI apad now preserves native tail packet sections across arbitrary physical I/O chunks, FIFO, planar constraints and nested padding. Sixty complete framecrc cases plus workerd cover the scoped path. The original fate-filter-apad target passes native Make, upstream expected bytes and Edge output with hash-locked generated WAV/helper provenance, increasing reviewed FATE execution to five cases. Extended finite padding modes and output selection are described below; infinite padding and resampling combinations remain incomplete.

Minimum-total apad whole_len now uses the actual sample deficit through FIFO/nested-padding count propagation. Zero deficits allocate no silence; small deficits do not reserve a full default 4096-sample packet. Ninety-six exact native framecrc cases, eight-byte CLI budget checks and workerd cover the new path. Duration modes and output selection are described below; infinite padding and resampling combinations remain incomplete.

Finite apad pad_dur/whole_dur now retain bigint microseconds and resolve at each operator rate with nearest-sample rounding. Count/section/buffer planners propagate asetrate in order. Native 240-case whole-framecrc comparisons, boundary unit checks and local workerd verify the scope; duration parsing is shared in avutil with CLI re-export. Output selection is described below; infinite padding and resampling composition remain incomplete.

Finite apad now supports output seek/duration/stop selection across input and silence packet sections, with per-section first-packet lengths and all-plane slicing. Native 128 complete-framecrc and 36 container/decode cases plus bigint/invalid-section unit tests and workerd verify the scope. Frame limits and positive sub-sample output durations are described below; actual resampling and infinite padding remain incomplete.

Finite apad output frame limits and positive sub-sample output durations now use bounded bigint packet-section arithmetic after time selection. Native 208 short-fixture and 80 multi-packet raw/AIFF whole-framecrc cases, partial-head/large-count unit checks and local workerd verify this scope. Actual resampling composition and infinite padding remain incomplete.

Finite apad now composes with automatic FIR rate conversion before/after negotiated format boundaries. Shared count/buffer planning uses actual post-conversion counts and stage rates; configured format descriptors allow padding after a zero-sample drain and on empty CLI inputs. Native evidence adds 1800 raw numerical/count cases, 288 container/timing cases and 72 exact empty-input framecrc cases; unit/resource checks and local workerd cover the EOF path. Semantic resampler packet scheduling is described below; simultaneous channel remix, infinite padding and complex graphs remain incomplete.

Finite automatic FIR now has independent semantic packet schedules with bounded bigint run formulas, zero-output input packet compression, native startup output-allocation overflow and 4096-sample drains. Output frame limits, partial-first seeks, positive sub-sample timing and framecrc use these schedules regardless of physical chunk size. Evidence adds 248 native plan scenarios, 1152 numerical CLI cases, 384 silent framecrc scenarios under two budgets, 144 nonzero fixed-point whole-framecrc cases and 144 container-input/raw-WAV-output cases, plus local workerd. Fixed Q15 coefficient conversion now includes the native float32 intermediate; long stereo fixtures catch the prior one-LSB errors. Empty configured-source padding reserves generated frame payloads before output creation. Floating checksum identity, extreme bounded-rational approximation, simultaneous remix and general conformance remain unverified.

## Initial video execution

The video phase now has fourteen declared 8-bit pixel layouts with odd-chroma geometry, owned rawvideo decode/encode, positive padded-stride row packing, finite headerless I/O and video framecrc. createMediaBackend routes explicit rawvideo input with rational/named frame rates, scoped frame limits, codec aliases, mapping and staged output. Native 3024 byte/framecrc comparisons plus 324 default/alias/empty/short-read cases pass; unit/resource/lifecycle checks, the actual Node CLI launcher and local workerd/R2 staging verify the path. Frame storage is preflighted against conservative simultaneous payload reservations. General compressed video, pixel/color conversion, scaling, video filters, frame-rate conversion, non-default metadata and production verification remain incomplete. See [rawvideo scope](raw-video.md).

Rawvideo scoped input/output `-ss`, `-t`, `-to` now follow separate copy and decode/encode timing plans. Native differential cases cover half-frame and microsecond boundaries, EOF fallback, explicit zero seek, encoder deadline and default high-rate probe packet duration transitions. See raw-video.md for scope and limitations.

The new portable swscale package provides component-preserving RGB packed/planar and YUV420 planar/semi-planar conversion with explicit alpha policy, positive padded strides, owned output and bigint PTS preservation. CLI -pix_fmt uses this path before rawvideo encoding; output layout growth and simultaneous payloads are preflighted. Native evidence adds 2856 byte/framecrc comparisons and 136 empty-stream cases, plus unit, actual launcher and local workerd/R2 staging tests. This is partial pixel conversion; color/range matrices, chroma resampling, scaling, negative strides, compressed video and production resource verification remain incomplete.

Default BT.601 color conversion adds forty RGB/YUV444/gray paths with exact Q15/Q13 intermediate/range rounding and explicit native signed-32 inverse behavior. Native evidence adds 1680 whole raw/framecrc scenarios plus 120 ramp/random cases, unit anchors, actual CLI and local workerd/R2 staging. [Color scope](pixel-color.md) records provenance, default assumptions and unverified color matrices, RGB/subsampled-YUV paths, chroma resampling, HDR and production runtime behavior.

Default bicubic chroma resampling now connects all six YUV layouts and all seven RGB inputs to subsampled YUV. Native evidence adds 1152 YUV-pair and 1120 RGB-forward scenarios, explicit filter/workspace budgets, unit anchors, actual launcher and workerd/R2 tests. The adapted chroma-filter.ts component carries LGPL-2.1-or-later provenance and license notices. Subsampled YUV-to-RGB, arbitrary scaling, custom matrices/ranges and production resource verification remain incomplete. See [chroma scope](chroma-resampling.md).

Subsampled YUV-to-RGB now has explicit aarch64/scalar arithmetic profiles and generic fractional interpolation, with 2128 default and 560 scalar native comparisons, unit/actual-CLI/workerd/R2 evidence. A measured nondeterministic aligned even-height default NV12/NV21 path is rejected before I/O and tracked by a pinned behavior fixture plus a separate diagnostic contract. Canonical default SIMD behavior, unwritten native tail allocation states, scaling and production conformance remain unverified. See [inverse scope](pixel-inverse.md).

## Gray video resizing

The fixed-default gray/gray8 resizer and rawvideo output-size CLI path now handle arbitrary positive resize ratios within frame/state budgets. Shared bicubic coefficient generation uses on-demand bigint weights, and gray evaluation retains one signed32 accumulation row. Native evidence covers 600 default/scalar raw cases, 518 full CLI outputs, ten actual Node-launcher outputs and local workerd/R2 framecrc with staging cleanup. Input/output size scope, copy ignoring output sizes, zero-frame/time output and pre-I/O resource checks are explicit. YUV extensions are described below. RGB formats, video filter graphs, aspect/color metadata, general conformance and production measurements remain incomplete. See [scope and evidence](pixel-resize.md).

## YUV video resizing

Same-format output-size resizing now covers YUV420P, YUV422P, YUV444P, YUVA420P, NV12 and NV21. Axis tables are shared across matching plane dimensions and UV components; one accumulation row is reused. Aggregate padded input storage and all workspace payloads are bounded before processing. Native evidence adds 3,600 raw API comparisons and 2,784 whole CLI time/framecrc comparisons; actual Node and local workerd/R2 paths cover sixty outputs and six staged outputs respectively. A supplementary pinned Linux x86_64 run matched 288 default/scalar raw comparisons. RGB resizing, combined color conversion/resizing, video filter graphs, metadata transformation and production performance remain incomplete. See [scope and evidence](pixel-resize.md).

## Native video size syntax

Input and encoded output dimensions share a parser for all 55 pinned FFmpeg size names and LP64 decimal/separator semantics. Layout/resource preflight remains mandatory; streamcopy still ignores output sizes. Evidence includes 62 empty-input native framecrc outputs, five nonempty named/numeric output cases, fourteen pre-I/O malformed cases, actual Node raw/framecrc and colon-separated workerd/R2 execution. This extends syntax coverage without claiming large-resolution performance or generic filter graphs.

## Linear video filter execution

A portable bounded chain planner and frame executor now connect null and constant-size scale to rawvideo CLI aliases. Output -s appends scaling after the chain. Intermediate frame/workspace payload is preflighted before I/O; streamcopy/filter combinations, expressions, branches and combined format negotiation fail explicitly. Evidence includes 504 native raw/framecrc comparisons, eight actual Node outputs, local workerd/R2 with staging cleanup and resource/ownership/cancellation unit tests. General graphs and production verification remain incomplete. See [video filter scope](video-filters.md).

## RGB resize integration

All seven RGB layouts now resize through Q6 internal YUV, bounded shared axes and three/four accumulation rows, including packed alpha expansion, GBRP rounding and identity copies. Public API evidence adds 4200 native default/scalar raw comparisons, CLI 3248 time/framecrc outputs, 96 alpha endpoint cases, seventy Node outputs and seven local workerd/R2 anchors. Filter-chain coverage now compares 840 native outputs. A fresh Linux x86_64 public-API probe matched all 336 default/scalar raw cases. Combined format conversion/resizing and general color/metadata/kernel behavior remain incomplete. See [numeric scope](pixel-resize.md).

## Fused size and format transformation

The resize API and standalone CLI output sizing now directly transform 154 format pairs with outputPixelFormat, shared component axes, pre-vertical range conversion and Q9 gray-to-RGB rounding. Equal-size requests delegate to established conversion paths; explicit filter format negotiation and geometry-changing YUV-to-RGB remain incomplete. Evidence: 14784 native API raw comparisons, 3696 whole CLI raw/framecrc outputs, thirty-two actual Node outputs and eight local workerd/R2 anchors, plus padded/budget/ownership and unscaled-delegation unit checks. See [scope](pixel-resize.md).

Supplementary fused-transform Linux x86_64 validation matched 616 default/scalar public-API raw comparisons across all 154 pairs at two geometry combinations; provenance and observations are archived.

## Resized inverse profiles

YUV-to-RGB resizing now uses bounded full-Q9/table rows with native vertical dispatch and explicit Linux MMXEXT emulation, including signed16 bilinear deltas, alpha truncation and final-two-row C fallback. The full API matrix expands to 196 pairs with 18816 native default/scalar raw comparisons and 4704 whole CLI time/framecrc outputs. Locked Linux regression covers 1008 default and 1008 scalar resized inverse outputs; Node adds 252 fresh native whole outputs and twelve explicit-profile/scalar locked outputs. Two local workerd/R2 profiles match 84 fresh native framecrc anchors. Unscaled semiplanar instability guards are preserved; general filter negotiation and production verification remain incomplete.

## Linear format negotiation

Video plans now bind output and single-format constraints to the proper scale anchors, insert unchanged-size conversion when needed, append output -s and preserve implicit final formats. Identity scales remain negotiation anchors before execution simplification. Plans expose immutable stages and fixed arithmetic; frame/workspace/intermediate-format budgets are checked before I/O. Native evidence adds 14112 negotiated raw API comparisons, 7056 constrained API comparisons, 1152 timed CLI outputs, 896 implicit/empty/zero outputs, 128 actual Node outputs and sixteen dual-profile workerd/R2 anchors. Declared-format candidate lists now negotiate shared sets, preserve chroma/alpha boundaries and reject duplicate canonical candidates before I/O. Another 2048 native CLI outputs, 256 actual Node outputs and sixteen dual-profile local workerd/R2 anchors cover this scope. Color-space/range options and general graph negotiation remain incomplete; fixed-reference numeric parsing is described below. See [scope](video-filters.md).


## Spatial reflection and empty filter defaults

Linear video graphs now support hflip/vflip across all fourteen declared layouts.
Owned tight positive-stride output preserves packed pixel components and UV pairs;
odd chroma dimensions, exact bigint PTS, padded input budgets and cancellation are
explicit. Reflections share candidate sets with connected format-preserving nodes
and reserve each intermediate frame without coefficient workspace.

Scoped evidence includes 448 native helper outputs, 20160 complete mixed graph
outputs under default/scalar arithmetic, 2048 CLI outputs, 256 actual Node outputs
and sixteen dual-profile local workerd/R2 framecrc anchors. Empty whole-option
null=/scale=/format=/hflip=/vflip= defaults have another 4200 native API outputs.
Negative-stride API input, arbitrary side data, timeline expressions, general
graphs and production Workers verification remain incomplete. Numeric/empty
candidate parsing is described below. See [current scope](video-filters.md).


## Fixed-reference numeric format candidates

The format filter now models LP64 base-zero integer conversion, signed32 enum
storage, explicit empty candidate elements and native gray/fixed-LE aliases for
the fourteen declared layouts. ASCII filter/key whitespace and candidate-level
validation retain native distinctions; canonical duplicates fail before I/O.
Integer work stays bounded after saturation. Numeric IDs outside these layouts,
labels/multiple chains, additional format options and other ABI profiles
remain incomplete.

Evidence covers 12600 mixed graph outputs, 98 spelling/boundary checks with implicit
raw output, 2048 timed/empty CLI outputs, 256 actual Node outputs and sixteen
dual-profile local workerd/R2 framecrc anchors. Preflight checks reject numeric
errors and intermediate budget expansion before any handles open. These are
scoped tests, not full format/error or production Workers certification. See
[format-token scope](video-filters.md).


## Linear filter lexical semantics

Linear video parsing now uses separate native-style token and option layers for
single quotes, backslashes and protected whitespace. Named arguments disable
remaining shorthand; final string fields determine dimensions, format and flags.
Terminal separators, native unclosed-quote behavior, comma size syntax and
height-only constant scaling are included. Labels, general topology, expressions,
other options and production verification remain incomplete.

Scoped evidence adds 18480 complete native graph outputs, 45 output/rejection
cases, 2048 CLI outputs, 256 actual Node outputs and sixteen local workerd/R2
anchors. Another 2048 recorded ASCII function vectors have pinned origin hashes
and a regeneration tool. All input/operator and intermediate resource limits
remain explicit. See [current syntax scope](video-filters.md).

## Public bounded frame FIFO

The public `@edge-ffmpeg/avutil` queue now supports owned cross-stream frames,
per-stream finish markers, choke state, bounded cooperative waiters and cleanup
fault reporting. It is a kernel for scheduler integration; the full CLI actor /
producer scheduler remains experimental. Accepted accounting and release fields
are snapshotted so a later caller-side field change cannot corrupt byte totals.

Scoped evidence consists of six ownership/lifecycle tests and 120 cached host
Native traces / 15,416 transitions, compared through the public API on Node and
local workerd. Native threads, full scheduler admission, Linux behavior, complete
heap/CPU accounting and production Workers are separate requirements. See
[the queue contract and regeneration procedure](thread-frame-queue.md).

## Public video encoder synchronization queue

`createVideoEncoderSyncQueue` now exposes the reference-tested video queue
kernel, including limiting streams, frame limits, EOF and overflow heartbeat.
Owned headers/release callbacks, retained byte/frame budgets and stable cleanup
errors are part of its TypeScript contract. Audio sample splitting and the full
CLI actor/task runtime remain unfinished.

Scoped evidence includes 110 cached host Native traces / 21,575 complete
operations compared on Node and local workerd, plus ownership and cleanup tests.
Full trace archives and digest verification preserve every compared field while
keeping runtime tests in small batches. See [the API and evidence scope](encoder-sync-queue.md).

## Public filter enable evaluator

`createFilterEnableTimeline` exposes enable expression state and explicit lifetime
management. Native flip scheduling remains caller-supplied; production CLI graph
registration is unfinished. 48 cached host cases / 384 operations compare full
pixel/reply traces on Node and local workerd. Invalid replacement crashes in the
Native reference are recorded separately and are not certified as matching.
See [the evaluator contract and evidence](filter-enable.md).

## Public timed command queue

`createFilterCommandQueue` now exposes bounded per-node command storage, stable
Native double-time ordering, ONE selection, synchronous processing and disposal.
64 cached host traces / 2752 operations compare all queue entries on Node and
local workerd. Experimental actor command paths now delegate to this public
kernel; full actor/backend promotion and complete CLI transport remain unfinished.
See [the queue contract and regeneration procedure](filter-command-queue.md).

## Public bounded rational reduction

`reduceBoundedRational` provides pinned Native continued-fraction reduction and
exactness reporting. 3,173 host cases match through the public API in Node and
local workerd. Experimental scale/aspect calculations now delegate to this kernel.
`INT64_MIN` remains explicitly rejected because upstream signed absolute value is
undefined there. See [the API scope and regeneration procedure](bounded-rational.md).

## Public number to rational conversion

`numberToBoundedRational` adapts Native av_d2q with explicit IEEE special values
and bounded fraction selection. 14,401 host cases compare every output field in
Node and local workerd. See [the API and regeneration scope](number-rational.md).

## Public scale expression state

`createScaleExpressionState` now supplies bounded single-input init/frame
expression state to experimental scale actors. 484 cached host Native init-mode
command traces / 2,840 operations match complete states in Node/local workerd.
Frame/pixel graph evidence is tracked separately; full backend promotion is open.
See [the API contract and regeneration scope](scale-expression.md).

Public scale frame-mode evidence now includes 224 Native traces / 1,792 operations
for n/t, unknown PTS, persistent/unused expressions, chroma variables and command
replacement. These scoped tests verify projected geometry/replies;
full pixel, graph and CLI backend promotion remain open.

## Video option selection and independent input clocks

Finite rawvideo now preserves last-matching output string options, eager numeric
frame-count validation, and typed input aliases applied after generic format
AVOptions. Physical demux rate, matching forced decoder rate and streamcopy output
clock remain separate, including seek and duration handling. A canonical corpus
contains 2,086 option-order and 800 independent-clock Native jobs, compared through
both backend factories on Node and local workerd/R2. Rejected cases compare only
success/failure classification. Full diagnostic, codec and CLI conformance remain
open. See [regeneration and scope](video-option-order.md).

## Streamcopy and signed video time integration

Finite rawvideo streamcopy now ignores encoder-only pixel/sync/timebase settings,
validates output rate controls and rescales packet timing to explicit output rates
without changing packet count. Its canonical corpus contains 2,520 Native jobs,
covering fourteen declared formats plus the gray8 alias, time/frame limits and
high-rate/coarse-clock behavior. See [streamcopy scope](video-streamcopy.md).

Video input/output seek and stop values may be signed; negative durations remain
rejected and audio time parsing retains its existing scope. Failed negative seeks
retain the Native probe-flush reading position. Forced decoder cadence applies
only after decoding a frame; empty/skipped sources keep physical demux fallback
clocks. A second corpus contains 8,038 Native jobs across single/two-source graphs,
all fourteen formats, empty inputs, rates, durations, frame limits and complete
raw bytes. See [signed-time scope](signed-video-time.md).

Both candidates passed existing 539 unit/integration tests and their full canonical
comparisons through public Node/local-workerd APIs before guarded integration.
The combined candidate also passed the 2,520-case streamcopy replay. Scoped R2
faults cover input generation changes, output-budget failure and cleanup. The
946-test report above covers these two integrations; it does not certify production
Cloudflare, arbitrary graphs/protocols, compressed codecs or full CPU/heap limits.

## Timestamp preservation and default synchronization

Finite rawvideo accepts copyts/start_at_zero and their inverse boolean forms,
including the pinned CLI's ignored suffix semantics for global flags. Preserved
packet clocks remain separate from forced decoder cadence and output seek clocks.
The decoder can initialize from a final physically seekable packet even when
accurate trim removes every frame. Automatic CFR retains Native VSCFR startup
behavior where the original simple source or copyts requires it; explicit CFR
remains explicit. Zero-frame output still obtains correct tentative parameters.

A new corpus contains 10,592 gray rawvideo jobs, compared through public Node and
local workerd/R2 APIs; four input-generation faults cover discarded-frame
initialization. Existing 539 unit/integration tests and 36 earlier canonical tests
passed on the final candidate before guarded promotion. See [timestamp scope and
regeneration](video-copy-ts.md). The stable987-test v17 report covers this integration. This does
not implement audio/compressed timestamp modes, nonzero container start metadata,
arbitrary graph/protocol behavior or full resource/runtime conformance.

## MP4 packet reading foundation

The public containers API now includes scoped non-fragmented MP4 video/audio
packet reading. Eighty-five fixed Native files cover timestamps, full payload
bytes, AAC-LC priming/padding, 64-bit tables and native interleaving through Node
and local workerd/R2. Input generation replacement and bounded parser faults are
tested. See [MP4 scope](mp4-demux.md). General detection, compressed decoding,
fragments and general edit lists remain unfinished; demuxer.mov is partial.
Scoped mux/CLI copy is described below.

## Finite MP4 mux and CLI copy

The public container API and createMediaBackend now connect finite local MP4
packet reading, metadata-only planning and transactional muxing.197 Node and204
local workerd/R2 CLI jobs match pinned Native packet contents/clocks and selected
stream/codec/disposition fields.92 public API copies include seven wide-time
cases; actual Node filesystems and R2 publication recovery are exercised.
See [MP4 mux scope](mp4-mux.md). Both demuxer.mov and muxer.mp4 remain partial;
compressed decoding/encoding, general edits/probing and other documented gaps
remain work toward the unchanged full FFmpeg goal.

## MOV-family muxers

The same copy path now writes the mov, ipod, 3gp, 3g2 and psp muxers with
byte-exact Native output (whole-file md5 and Native framemd5) for H.264,
MPEG-4 Part 2, AAC-LC and MOV MJPEG: 888 corpus outputs for mov/ipod/3gp/3g2,
16 psp outputs with 206 reproduced PSP refusals, 81 generated-input outputs,
extension selection and the m4a/3gp/3g2 demuxer aliases. PCM, faststart
output, metadata and Workers runs remain open. See
[MOV-family muxers](mov-family-muxers.md).

## Fragmented MP4/MOV output and ismv

The copy path also writes fragmented mp4 and mov (`-movflags frag_keyframe`,
`empty_moov`, `default_base_moof`, `omit_tfhd_offset`, `separate_moof`,
`frag_every_frame`, `skip_trailer`, `-frag_duration`, `-min_frag_duration`,
`-frag_size`, `-fragment_index`) and the `ismv` muxer, replaying the demuxer
order, mux.c's interleaver and `avoid_negative_ts` in front of a port of
movenc.c's fragment state machine (moof/traf/tfhd/tfdt/trun/tfxd, mfra). Output
is byte-exact (whole-file md5 and Native framemd5) for 1110 corpus outputs in
five modes and 136 generated-input outputs (H.264, MPEG-4, AAC, MOV MJPEG;
video+audio, B-frames, audio only, frag_duration-driven, long audio). Native
option and `mov_init` refusals are reproduced; `dash`/`cmaf`/`global_sidx`,
`isml`, `ism_lookahead`, `delay_moov`, `hybrid_fragmented` and the encoder
routes are refused. See [Fragmented MP4/MOV output](mp4-fragmented.md).

## DASH muxer (static VOD)

`-f dash` (or an `.mpd` output) stream-copies MP4 H.264, MPEG-4 Part 2 and AAC
into a static MPD with one fragmented-MP4 representation per stream: the
dashenc.c segmenting (`seg_duration`, templates with or without a timeline,
segment lists, `single_file` byte ranges, name templates) and, per
representation, the movenc.c `+dash+delay_moov+skip_trailer+frag_custom`
context (delayed ftyp + empty moov with an edit list, styp + sidx + moof +
mdat segments). The manifest and every segment are byte-exact with the pinned
reference on 721 jobs (stored H.264/AAC fixtures, Native mpeg4/aac encoder
outputs, the MP4 demux and H.264 MP4 corpora). Streaming, low-latency, live
windows, WebM, HLS playlists, HTTP output and encoding are refused. See
[DASH muxer](dash-muxer.md).

The latest fully passing root report (v18, 2026-11-21T10:50:28.827Z) passed1004tests,
448contracts and14gates with stable source/reference. It covers the MP4 mux/CLI
integration. The subsequent selection/language integration requires a fresh full
report. Production/full compatibility certification is false.

## MP4 selection and language metadata

Ordered negative maps, input ID selectors and MDHD language handling extend the
scoped packet-copy path. The candidate passed320negative-map jobs through each
Node/R2 path,1812Node/780R2ID jobs,65536language conversions against pinned C,
and342language CLI jobs through each Node/R2 path. General selector grammar,
metadata, codecs and runtime resource certification remain incomplete.
See [selection scope](mp4-selection.md). A fresh complete root validation is
required for this integration; the full FFmpeg goal is unchanged.

## BMP codec and declared image2pipe

A scoped media engine path adds owned BMP decode/encode packets, explicit RLE
row-capacity profiles and bounded BMP image2pipe parsing with transactional CLI
output. The isolated integration passed20 tests plus28 existing regressions;
production integration requires a new full report. The five BMP/image2pipe
capability entries remain partial. See [BMP scope](bmp.md). The full FFmpeg
compatibility goal and uncertified status are unchanged.

The subsequent v19 root report (2026-11-21T11:36:38.817Z) passed all1030tests
and14gates with stable source/reference, but its overall result failed: one
MP4 language Workers contract used a shortened test name and remained unverified.
The other472contracts passed. The binding is corrected in this integration;
a fresh full report must verify the combined source. The failed v19 evidence is
retained unchanged.

The v20 report (2026-11-21T12:32:11.764Z) retained stable source/reference and
passed508unit,51integration and296differential tests. Workers passed190/196;
six assertions in signed-video-time.test.ts exceeded their unchanged60second
limits. All other gates, including FATE, passed. The original unchanged file
subsequently passed16/16 in isolation (236.86seconds total). The test now connects
Vitest cancellation to request dispatch and stops further iterations after timeout,
with group/case diagnostics, to prevent expired work overlapping later groups.
No deadline or Native case inventory was relaxed. A new full report is required;
v20 remains a failed report rather than a full validation claim.

The v21 full report completed successfully at2026-11-21T13:33:40.570Z
(run2026-11-21T12-49-11.828Z-0467381a-7676-4d36-b5c4-abfed0d33e4b).
All1051tests passed:508unit,51integration,296differential and196Workers.
All494scoped comparison contracts and14gates passed, including the reviewed
FATE profiles; source and reference snapshots stayed stable throughout the run.
This validates the integrated BMP path and cancellation changes within their
recorded scopes. Earlier failed v19/v20 reports remain preserved. Full FFmpeg
compatibility remains uncertified, and the manifest still has163partial and
2336unimplemented entries. Unpromoted MP4-edit and H264 experiments are separate
from this production-tree evidence.

## H264 public API integration (2026-11-22)

The bounded TypeScript AnnexB/AVC decoder API is now exposed by avcodec with
an explicitly supplied trusted precompiled module. LGPL adaptations and
notices are retained.2public API boundary tests and20candidate differential/
lifecycle tests pass; production typecheck passes. This is not CLI decoder
integration or a codec capability promotion. The previous full1051test report
predates these source changes and is not a report for this new tree. Formal
codec build/artifact packaging, contracts and a new full report remain needed.

MP4/H264 CLI prerequisites now include shared streamselection (32existing
Native/Workers tests pass), bounded AVC configuration extraction and Native
MOV-style initialvideo-delay estimation.4complete fixtureMP4 decode results
matchNative with inferred delay; using0unconditionally lost7of9B-stream
frames and is explicitly rejected by retained differential evidence. CLI
decode routing and contracts are still pending.

MP4-to-rawvideo passthrough CLI routing is now connected through an explicitly
supplied codec module.4inputs x4frame-limit cases matchNative through the
public backend and actualNode launcher. Localworkerd/R2 matches16normal
cases and4failure/cancellation/configuration cases, with no orphan staging
objects.2backend pre-I/O boundary tests and launcher module-file validation
pass; existingNode MP4copy regression passes. Formal capability promotion,
full-source release assembly and a current-tree fullreport remain pending.

## H264 report and POC reset follow-up (2026-11-22)

The v22 report completed at2026-11-21T16:11:20.353Z
(run2026-11-21T15-29-30.599Z-736ff897-70a0-48f5-ba17-9c709c37920b).
All1060tests passed:516unit,52integration,296differential and196Workers.
All14gates passed, with sourceStable and referenceStable true. This covers
the preceding API/CLI integration; it does not certify full compatibility.

Subsequent POC1/2 experiments identified an SDK failure when all reference
pictures retain POC0. An isolated progressive-picture calculation and MMCO5
metadata path now match the pinned Native decoder on23owned streams,
471frames, including frame-number wraps, signed deltas, repeated MMCO5 and
multi-slice reset pictures. The same471frames pass localworkerd. These
codec/ABI changes have not replaced the pinned public module or capability
manifest. General recovery and interlaced behavior remain incomplete.

The production display policy now clears history for an explicit reset;
2unit regressions cover inferred delay and a non-key reorder boundary.
The delay regression fails on the preceding implementation. This change
postdates v22, so that report does not validate the current source tree.

The progressive POC1/2 calculation, MMCO5 metadata and versioned ABI2 adapter
are now integrated. Two clean builds and a source-only rebuild produce the
same375241byte module, SHA256
`1b14bb76bdf5629975dccb6096e12b28875ce53f588f05456560c8bdd13af36a`.
The source staging contains372SDK files plus managed build/adapter sources;
final runtime notices/release assembly remain pending.

Formal differential and localworkerd tests now cover47owned streams,
615frames, including24MMCO5/B-direct cases at varied reorder depths.
The committed generators reproduce all47byte streams. The Native test
rebuilds its guarded frame oracle and compares every frozen expected frame
before checking public decoder pixels, metadata, int64 clocks and cleanup.
The codec/decoder manifest entries are partial:165partial,2334unimplemented;
no conformance or general H264 bit-exact certification is asserted.

All519unit tests and2new functional tests pass, along with typecheck,
declarations, lint and boundaries. CI now builds the pinned independent codec
explicitly and passes it with reference artifacts to the Workers job. The CI
definition has not yet been exercised on the canonical host. These changes
postdate v22; a current-source full report is still required.

## H264 wide corpus and pre-copy budget check (2026-11-22)

v23 completed at2026-11-21T17:15:48.881Z
(run2026-11-21T16-36-08.387Z-2d4f614e-460c-470c-92d2-5af164a08eff).
All1065tests passed:519unit,52integration,297differential and197Workers.
All496contracts and14gates passed; source/reference snapshots remained stable.
This report validates the preceding47stream/615frame integration, not the
following changes.

While v23 ran, an isolated work copy expanded the corpus to72self-owned
streams/859Native frames. Moving CAVLC/CABAC, active weighted P prediction,
reference B pictures, spatial/temporal direct modes,8x8 transforms and HD crop
vectors supplement the normative POC/MMCO5 and independently assembled cases.
All72packet streams regenerate byte-for-byte on the recorded host. A fixture-only
OpenH264 encoder rebuild matches its existing pinned Wasm; x264 remains a
developer fixture tool, never a runtime fallback.

Formal MP4 tests now compare26inputs/146mapping and frame-limit cases through
fresh Native FFmpeg, actual Node CLI and R2. Fifteen extra controls include
late NAL/length faults, input mutation, explicit resource exhaustion, preserving
existing files, overwrite success and aborting two uploaded multipart parts.
No orphan staging/upload counters remain. Fault effects are transactional
guarantees, not general Native damaged-output equivalence.

An allocation trace also exposed an AVC prefix copied before its byte-budget
check. The integrated guard rejects it before copying;384boundary combinations
preserve conversion/ownership behavior. The work copy passed all521unit tests,
typecheck, declarations, lint and boundaries, plus the four wide functional
tests. These changes postdate v23 and require a new full report. Generic
`execution-failed` budget diagnostics and broader recovery/field/encoder/runtime
coverage remain incomplete.


## H264 typed resource failures and v24 evidence (2026-11-22)

v24 completed at2026-11-21T18:09:50.820Z, run
2026-11-21T17-29-07.325Z-3cc65b6b-06be-4c7b-aa85-5a9d2159e017.
All1069tests passed:521unit,53integration,297differential and198Workers;
source/reference snapshots remained stable. This validates the wide corpus
and pre-copy guard above, before the following typed-error changes.

The isolated resource-error candidate was promoted only after v24 finished
and all18base/candidate file hashes matched its receipt. H264ResourceError
extends H264InputError and identifies declared resource exhaustion. The MP4
backend maps this class to resource-budget while retaining its cause; it does
not infer categories from message text. Malformed input, cancellation and
output publication/cleanup retain their existing diagnostics. A sixteenth R2
control verifies cleanup acknowledgement failure preserves the original
pending-packet resource cause and leaves no staging objects or uploads.
The integrated tree passes527unit tests, typecheck, declaration generation,
lint and package boundaries. A new full report is required for these changes.

A separate ignored distribution draft inventories the current ABI2 module's
90linked archive members and670translation-unit inputs. All58runtime object
primary source paths and compiler producers match extracted DWARF evidence.
The draft includes full headers, per-file notices and libunwind header notices;
all1083inventoried files were hash-verified. Rebuilding its SDK sources with
the pinned external emsdk runtime/cache reproduces the current Wasm hash.
This is not a self-contained compiler/runtime-source rebuild or publication
clearance. Source-specific licensing review, final assembly, canonical CI,
production runtime verification and full FFmpeg compatibility remain open.


## H264 processing, matrix and framecrc integration (2026-11-22)

v25 completed at2026-11-22T02:57:13.191Z, run
2026-11-22T02-10-42.045Z-de736040-9efd-4a6c-bf9b-40d124f13b81.
All1075tests passed:527unit,53integration,297differential and198Workers.
All498contracts and14gates passed, with stable source/reference snapshots.
This validates the typed-resource integration before the following changes.

After v25 terminated, four isolated candidates were integrated in dependency
order with every base/candidate hash checked.63ordered file copies cover47unique
files; previous files and final hashes are retained in ignored promotion evidence.
The candidates connect bounded spatial filtering/scaling/format conversion,
limited-range YUV matrix profiles, framecrc timing and explicit build-cache choice.
The codec module remains the same375241byte independent ABI2Wasm (SHA1b14...).

Processing contracts include128actual NodeCLI comparisons and18large reductions;
a scalar coefficient-alignment difference previously changed4HD output bytes.
Color contracts include2432direct Native comparisons,32automatic matrix CLI
successes,4Native/candidate BT2020-CL failures,72workerd/R2 comparisons and owned
matrix/range metadata. Full-range RGB remains unfinished; full-range gray luma
now preserves its source range. Both existing unstable semiplanar reference paths
and Native-rejected matrix10 stay explicitly rejected.

Framecrc contracts include324base NodeCLI cases,15derived-clock cases,20aspect
cases,27source-clock tracks and53workerd/R2 comparisons with2rollback controls.
The new parameters snapshot retains active SPS geometry,SAR and nominal rate;
MP4 pasp wins over SPS aspect. Scale/transpose preserve display aspect. Zero-frame
output initializes headers. Native rate probing with399standard candidates fixes
a variable schedule whose average200/9 differs from guessed89/4. These paths
reuse bounded owned frames, encoder timestamp rounding and transactional output.
General CFR/auto modes,all probe termination/parameter-change/TKHD/metadata/error
semantics and production isolate-memory conformance remain unfinished/unverified.

A real empty-cache build regenerated12Emscripten libraries and reproduced1b14.
381sysroot header hashes and all90linked objects after stripping DWARF matched.
The new optional --cache build parameter survives emsdk_env.sh initialization;
its standalone source rebuild was executed successfully. Compiler/LLVM/Binaryen
remain pinned prebuilt components; full toolchain-source reconstruction and final
license/publication approval are not established. Source staging is refreshed
separately from the ignored distribution draft.

The integrated source requires a new full report. Expected counts are1091tests:
528unit,60integration,302differential and201Workers, plus513contracts if all pass.
Capability states remain165partial and2334unimplemented. None is promoted to
conformant or bitexact merely from this scoped evidence; full compatibility is
not certified.


The integrated root passes15functional files/19tests. Typecheck,declarations,
lint and package boundaries passed. The first concurrent check timed out two
unit tests at the unchanged5second limit; an isolated1008-case Linux resize test
passed in1.2seconds. A default-parallel unit-only retry still timed out that test.
The Vitest default now bounds execution to one worker, matching the other suites;
no assertion or timeout was relaxed. All528unit tests then passed (17.88seconds),
with the affected fuzz/resize tests taking0.81/1.57seconds. These are test-runner
resource observations, not production performance guarantees.
The updated389file SDK/build/adapter source staging was hash-verified. A new
v26full report is started for this integrated source; its result is pending.


### Isolated full-range RGB candidate after v26 launch

This section describes the full-range changes integrated after v26 terminated.
V26 did not include these additions. It failed only the Node/workerd timed
transpose aspect regression described below.
Full-range RGB coefficients now cover eight matrix profiles across direct,
filtered and resized output. Legacy yuvj420p/422p/444p inputs force full numeric
range even when frame range metadata says limited, matching Native handle_jpeg.
Native range transitions exposed this distinction; the input frame metadata
remains unchanged. MP4 graph negotiation retains the original source format.

Scoped candidate evidence:2432 fresh full-range matrix comparisons,144 legacy
input comparisons,12 spatial graph comparisons, four24-picture range schedules
in both arithmetic profiles through direct/graph output,264 NodeCLI full-range
comparisons,8 NodeCLI range-transition comparisons and152 workerd/R2 comparisons
plus3 rollback controls. The transition MP4 fixtures disable edit lists; trimming
edits remain unsupported. Final type/static checks and528units passed after the locked-fixture addition.

Canonical Linux audit completed5120 limited/full-range numeric comparisons
(default x86_64 and scalar) with0differences and stable reference binary SHA256.
Native hashes are retained independently of candidate output in a locked fixture,
with source/bundle/input/container provenance and a reproduction tool. The final portable locked-fixture regression passed all5120hashes in2.13s.
Expected combined counts are1099tests (528unit,62integration,307differential,
202Workers),521contracts. These are expected counts, not a completed full report.
No capability is promoted to conformant/bitexact by this candidate. General
SPS/parameter transitions, range/transfer/primaries handling, all edit lists,
production-resource conformance and complete FFmpeg compatibility remain open.


### Full-range and transpose aspect integration; v27 pending

v26 terminated2026-11-22T04:14:05.477Z with stable source/reference snapshots.
Its1091tests had2failures: the same zero-frame setsar/transpose case on Node
and workerd (301/302 differential,200/201 Workers;unit528/integration60 passed).
Common transpose now inverts SAR, but activation actors inverted it a second
time. Removing only the duplicate inversion restores both1134-case corpora.

After terminal v26,28 full-range files and the one-file aspect correction were
integrated with all base/candidate/final hashes checked and originals retained.
Root type/declaration/lint/boundary checks and528units passed10.83s. Root targeted
functional validation passed10files/13tests129.77s, including full/limited matrix
paths,5120locked Linux comparisons, legacy input, range transitions, actual
NodeCLI/workerd output and the1134-case aspect corpus on both runtimes.

A new full report v27 is pending for1099tests/521contracts/14gates. Passing
scoped checks does not certify complete compatibility. MP4 edit-list and
best-effort timestamp work remains isolated and is not included in Root/v27.


### MP4 video-edit continuation integrated after v27

The continuation integrated after v27 adds Native single video edit reconstruction, picture
discard after reference decoding, separate raw/best-effort timestamps and strict
MP4 copy timestamp normalization. The canonical71-input generator includes
version0/version1 pairs, values above2^32 and int64 media-time limits. All71
packet/decode-clock/Node-copy comparisons pass. The prior68-input functional
batch passed816 actual NodeCLI H264 comparisons,544 workerd H264 comparisons
and68 edited workerd copies with rollback/cleanup controls. Final71-input functional checks passed3files/3tests160.91s:852NodeCLI H264,
568workerd H264 and71workerd copies with fault controls. Final type/static
checks and529unit tests passed15.18s after the boundary fix.

Expected combined counts are1106tests (529unit,63integration,310differential,
204Workers),527contracts. Root v27 does not include this continuation. No new
capability conformance is certified; general multiple/empty input edits and
metadata/error/resource/production conformance remain incomplete.


### v27 completed; single-video-edit integration; v28 pending

v27 completed2026-11-22T05:05:47.501Z with1099tests (528unit,62integration,
307differential,202Workers),521contracts and14gates passed. Source and
reference snapshots were stable; compatibilityCertified remained false.

After terminal v27,31 implementation/fixed-fixture/specification files from the
71-input edit continuation were integrated with every base/candidate/final hash
checked. Four historical generated reports were excluded from the candidate so
the verified v27 reports remained intact. Original implementation files and
receipts are retained in ignored promotion evidence.

Root type/declaration/lint/boundary checks and529units passed12.64s. Root
post-integration functional validation passed11files/15tests283.38s, covering
71packet/decode-clock/Node-copy inputs,852actual H264 NodeCLI comparisons,
568H264 workerd comparisons,71edited workerd copies, old MP4 copy/wide cases,
existing framecrc clocks and27original H264 source clocks. Fault and publication
controls remain scoped transactional guarantees, not exact Native error effects.

The new full report v28 is pending for1106tests/527contracts/14gates. Root
includes single unit-rate video edit handling across version0/version1 and the
recorded int64 boundary cases; leading-empty and file-start normalization work
remains in a separate working copy. General multiple-media edits, metadata,
errors, production resources and complete FFmpeg compatibility remain open.


### Isolated leading-empty/file-origin continuation (excluded from v28)

The next continuation adds leading empty video edit delays, true zero-entry and
all-empty lists, default Native recovery of inconsistent entry counts, stream
start ticks and file-wide microsecond origin. Default copy normalization occurs
before mapping and retains relative delays of selected later streams. Positive
mux DTS origins use empty output edits.

The canonical generator freezes78 inputs and36 mappings with Native-only probes
and binary/source manifests. Formal4-file differential validation passed, plus
Node1296, H264 workerd864 and workerd copy72 comparisons with fault controls.
Separate Node72/workerd72 all-empty controls verify failure and preservation of
existing output; exact Native exit183/output truncation is not claimed equivalent.
Final type/declaration/lint/boundary checks and529units passed17.13s after
the last test/contract additions. The five canonical JSON artifacts reproduced
byte-for-byte in a second complete Native generator run.
Expected combined counts are1115tests (529unit,65integration,314differential,
207Workers),536contracts. v28 does not include this continuation. Multiple media
intervals, fractional rates, general metadata/errors and production resources
remain incomplete; no capability is certified conformant or bitexact.

### v28 terminal and integrated MP4 continuation; v29 pending

v28 finished2026-11-22T06:10:03.239Z:1106tests passed (529unit,63integration,
310differential,204Workers),527contracts and14gates. Source/reference snapshots
were stable; compatibilityCertified remains false. Evidence is under
`.build/evidence/2026-11-22T05-17-18.080Z-cf3c1a18-000d-4989-b774-bb636afcc324/`.

After v28 terminated,72 implementation/fixed-oracle/specification/test files
were integrated from four dependent candidates with base/final SHA checks and
backups. Generated compat/reports outputs were excluded. This brings the earlier
leading-empty/file-origin work into Root and adds zero-packet track omission,
multiple video media intervals and default MOV video rate-word handling.

The multiple-edit fixture has60 Native-only inputs with2/3/4/8 entries, separate
no-fill/default packet expectations and fresh Node/R2 copy comparisons. New
H264720Node/480R2 comparisons and2716 previous H264 comparisons passed in the
isolated tree. The96-case rate fixture matches fresh Native Node/R2 copies: the
reference reads and ignores the field in default advanced MOV, rather than
retiming the stream. Both fixtures reproduced all JSON artifacts in a second
complete generator execution. All2499capabilities remain partial/unimplemented
or runtime-blocked;165 are partial and none are certified.

Root type/declaration/lint/boundary checks and533units passed10.83s after
integration. Targeted Root functional verification passed10files/12tests55.80s; full
report v29 is starting for1130tests (533unit,66integration,320differential,
211Workers),546contracts and14gates. These are expected counts, not a completed
combined report. Negative media times other than-1, unrestricted-SPS delay
probing, general rate/strict semantics, metadata/errors and production resource
conformance remain open. The negative-media investigation stays isolated.


### v29 terminal; isolated AAC multiple-interval continuation

Root v29 finished2026-11-22T07:13:17.703Z with1130 tests
(533unit,66integration,320differential,211Workers),546contracts and14gates
passed. Source/reference identities remained stable. This is development
validation, not complete compatibility or production certification.

The dependent AAC multiple-interval continuation adds288 canonical inputs:
12 owned AAC-LC mono/stereo,primed/unprimed sources at8k/44.1k/48k,
short/16copy-loop lengths,ELSTv0/v1 and contiguous/repeated/reversed/middle-empty/
zero-duration/long-unaligned-trim patterns. Native-only fixtures regenerated
independently with all4 JSON artifacts byte-identical. Raw source timing/skip
fields,288 Node copies and288 local workerd/R2 copies match fixed/fresh Native
metadata and payload hashes. Three R2 rollback controls pass. No container-byte
identity is claimed. Four canonical test files passed in81.24s; static gates
and535 unit tests passed. Exact expansion-memory/sample limits and cancellation
are tested independently. General composition offsets/differing clocks,
strict/probing/error semantics and measured production resources remain open.

The new helper reconstructs first-entry skip/preroll and original TTS cursor
semantics with bounded typed arrays. AAC backwards DTS remains in source order
until mux normalization; AVC-specific probing only visits selected video tracks.
This extends demuxer.mov/muxer.mp4 partial status, without claiming AAC decoding.
Combined expected counts after all staged layers:1144 tests,558contracts.
Broader legacy/H264 regression and clean promotion are still pending here.


### AAC continuation integrated; Root validation pending

The isolated legacy regression passed7files11tests in226.16s, including
720 H264 multiple-edit Node comparisons and prior MP4/AAC copy contracts.
After terminal v29 and successful candidate validation,54 unique files from
negative-media-time, AAC leading/partial-priming and AAC multiple-interval
layers were integrated with every base/staged/final SHA verified. Original
Root files are preserved under .build/promotions/pre-mp4-audio-integration.
Generated compat/reports outputs were excluded from all promotions.

Root static/unit and focused functional checks precede full v30. Expected
counts are1144tests (535unit,67integration,327differential,215Workers),
558contracts and14gates. No complete FFmpeg compatibility is certified.


### Isolated AAC signed64 search continuation (excluded from v30)

An additional240-case Native audit found12 source-index mismatches despite all
commands succeeding:ELSTv1 mediaTime INT64_MIN selected the first packet with
skip1024 instead of Native's final packet without skip side data. The pinned
mov_fix_index signed64 mediaTime-minus-timescale search wraps before its clamp
to the first source DTS. The isolated helper now reproduces that arithmetic;
output timestamps remain separately checked for sentinel/overflow.

Deep raw240 comparisons and neighboring96 boundary comparisons pass;240 Node
and local workerd/R2 copies plus3rollback controls pass in62.23s. Canonical
Native-only fixtures expand the boundary positions to192 cases across all12
owned mono/stereo,primed/unprimed,8k/44.1k/48k sources,short/16copy-loop and8
signed64 boundary/control positions. Independent regeneration reproduces all4
JSON artifacts byte-for-byte. Canonical192raw/Node/R2 and existing288raw/Node
regression passed5files5tests75.04s. Allstatic+535units passed15.43s.

This remains a separate candidate while Root v30 is running. Expected combined
counts after promotion:1147tests (535unit,67integration,329differential,
216Workers),561contracts. No full/prod/error/codec-decoding certification.


### Isolated AAC independent clock continuation (excluded from v30)

216 Native copies with independently changed MDHD clocks succeeded while the
previous implementation rejected all216. The continuation separates track ticks
from AAC sample units, floors nominal packet duration into track ticks and
converts final discard padding into samples. Positive STTS sums limit declared
MDHD duration as in pinned mov_read_stts. MOV's initial skip representation is
retained. Audio copy uses ASC output clocks and stateful coarse clock correction
adapted from av_rescale_delta. Source PTS/DTS,duration,timebase and skip-side data
are stamped independently and checked during payload iteration; changed source
duration aborts staging and preserves prior output even when rounding hides it.
Movie timescale uses original input clocks before audio output rescaling.

An authored-clock216-case extension also rescales timing tables. Combined432
Node/workerd-R2 cases plus3fault controls and legacy197/60/66/114copy jobs passed
6files10tests154.85s. The canonical Native-only generator expands to all12 owned
mono/stereo,primed/unprimed8k/44.1k/48k sources,short/long,v0/v1,three edit patterns,
three MDHD clocks and two timing modes:864inputs. An independent full regeneration
reproduced all4 JSON artifacts exactly. Canonical864raw/Node/R2,old288raw/69raw
and2clock guard units passed7files7tests210.05s. Allstatic+537units passed25.74s.
The720-comparison H264 multiple-edit Node regression passed139.30s.

This candidate depends on the separate signed64 boundary candidate and remains
outside the running Root v30. Combined expected counts after promotion:
1152tests (537unit,67integration,331differential,217Workers),564contracts.
AAC decoding, ASC/sample-entry disagreement, composition offsets, strict/probe/
error semantics and measured production resources remain unfinished.


### Isolated AAC sample-entry precedence continuation (excluded from v30)

A60-input Native audit accepted every sample-entry mutation while the previous
candidate rejected12zero-rate entries and exposed24wrong sample rates. Supported
AAC-LC AudioSpecificConfig is now parsed before header validation and supplies
effective codec sample rate/channels despite zero/differing entry words. The
original entry bytes/raw container channels remain accessible. Copy metadata
regenerates rate/channel words from ASC parameters as in mov_write_audio_tag.

The canonical Native-only corpus expands to108inputs from all12 owned sources:
entry rates0/8000/44100/48000/65535 and channels0/1/2/7 with fixed ASC. Raw metadata
and Node/workerd-R2 output header words,stream/packet clocks,skip data and payload
hashes match fresh/frozen Native. Three R2 rollback controls pass. Independent
regeneration reproduced all4JSON artifacts exactly. Canonical3files3tests passed
38.63s,allstatic+537units passed23.43s;prototype5file5test regression40.94s also
covered114existing AAC maps and288interval/192boundary raw comparisons.

This continuation depends on the signed64 boundary and independent-clock layers;
it remains separate from running Root v30. Expected combined counts after all
three layers:1155tests (537unit,67integration,333differential,218Workers),
567contracts. Unsupported ASC types,codec decoding,full/prod/error conformance
remain unfinished. Container-byte identity is not claimed.


### Isolated AAC explicit-frequency continuation (excluded from v30)

Equivalent explicit24-bit AAC-LC frequency syntax succeeded in12 Native copy
commands while the prior candidate accepted only6. A bounded bit reader now
preserves subsequent channel/frame-length bits and rejects truncated explicit
fields. AAC decoding remains unimplemented. Pinned ffprobe fails when opening
its AAC decoder on sampling index15, so its missing packet output was not used
as an oracle. A host-only C packet probe links to fixed reference static
libraries and uses unmodified libavformat discovery/read APIs. Each build checks
commit/headers/binaries/library/compiler/source hashes and12standard ffprobe
cases; the canonical oracle additionally passed1533 standard comparisons.
Production packages never execute/link Native FFmpeg.

384 canonical Native-only inputs cover12owned,60leading,288multiple intervals,
12Nativefaststart and12widev1sources with one extra movie tick beyond2^53.
Descriptor/ancestor sizes and affected chunk offsets are rewritten. The probe
emits all64-bit integers as decimal strings; wide source/copy behavior is
compared without JavaScript precision loss. Source metadata/packet identity,
clocks/skip/payload hashes and Node/workerd-R2 copy ASC/fields/payload hashes
match fresh/frozen Native;3rollback controls pass. Independent-directory
regeneration reproduced all4JSON files exactly using an owned probe-cache copy.
Final canonical4files4tests passed103.49s;allstatic+538units passed19.95s.
Earlier372-case validation passed84.55s before wide/string protocol extension.

This is a separate candidate after the three prepared AAC continuations.
Expected combined counts after promotion:1159tests (538unit,67integration,
335differential,219Workers),570contracts. Other ASC types/PCE/SBR,zero explicit
frequency,codec decoding,full/probe/error/production conformance remain open.


### v30 terminal; four AAC continuations integrated; v31 pending

Root v30 finished2026-11-22T08:35:38.451Z:1144tests (535unit,67integration,
327differential,215Workers),558contracts and14gates passed,with stable source
and reference snapshots. This remains development validation,not complete
FFmpeg compatibility or production certification.

After terminal v30,59 unique files from the signed64 search,independent clocks,
sample-entry precedence and explicit-frequency layers were integrated with all
base/staged/final hashes checked. Original Root files are preserved under
.build/promotions/pre-mp4-aac-continuation. All generated reports/capabilities
were excluded from promotion. Root checks and focused functional tests precede
full v31 for1159tests (538unit,67integration,335differential,219Workers),
570contracts. Zero-frequency fallback work remains in a separate prototype.


Root59-file integration validation passed:allstatic+538units15.97s and focused
9files9tests191.38s. The focused run covers all four new raw/Node-copy families
and the384-case explicit-frequency workerd/R2 path with rollback controls.
Full v31 is starting for1159tests/570contracts/14gates;Root sources are frozen
until terminal validation. The zero-frequency continuation remains isolated.


### Isolated AAC zero-frequency fallback (excluded from v31)

Native accepts explicit-frequency0 metadata and fills sample_rate from MDHD
when its timescale is greater than1.60 canonical inputs cover12owned sources
and nominal/half/double/1000/one clocks. All60 demux metadata/index/payload probes
match,including12unresolved sample_rate0 cases atclock1.48Native/Core copies
succeed and match ASC/stream/packet metadata and payload hashes;the12unresolved
copies fail. Node failures preserve an existing output sentinel;R2 failures
publish nothing.3cancellation/write/planning-budget controls pass.

The60-case Native-only oracle regenerated independently with all4JSON artifacts
byte-identical. Canonical3files3tests passed18.32s;copy controls hardened to
reject process crashes/timeouts then passed2files2tests16.83s. Allstatic and
538units passed17.23s. Earlier5file5test26.62s regression also covered384explicit
raw and108sample-entry copy cases. The separate known-difference record states
Native exit234 versus generic Core1;exact failure protocol is not conformant.
Tests permit future Native-matching codes without locking this difference in.

The implementation retains zero ASC rate until container fallback,permits
unresolved demux metadata without nominal duration filling/divide-by-zero and
rejects unresolved copy plans before writer publication. Fallback clocks beyond
signed sample-rate range remain unsupported. This candidate is isolated while
Root v31 runs. Expected next counts:1162tests (538unit,67integration,
337differential,220Workers),573contracts. Full/error/codec/prod conformance
remains unfinished.


### Isolated Native MP4 exit-status propagation (excluded from v31)

Core ExecResult.exitCode was restricted to0|1. ExecutionError now optionally
carries a validated1..255 status;ordinary failures stay1 and cancellation
retains its existing cancelled result. ExecResult's public TypeScript status
is widened to number. Node CLI already forwards the result,and Workers expose
it in the API response. Tests cover opt-in234,generic/foreign errors,
cancellation and invalid failure status bounds.

MP4 copy validates resolved sample rate on selected audio tracks after codec
resolution and before opening output. Pinned mux.c AVERROR(EINVAL) becomes
process status234;the canonical reason is sample rate not set. Existing12
unresolved-rate cases now match Native exits on Node/workerd-R2. New9two-audio
sources retain a valid later stream and an invalid first stream:54auto/first/
later/both/reverse/duplicate jobs produce27successes and27Native234failures.
All fresh/frozen Native statuses,positive metadata/ASC/payload hashes and
canonical failure reasons match. Failed Node writes preserve sentinel output;
R2 publishes nothing. Three R2 rollback controls pass.

Canonical5files7tests passed25.06s (includes existing60caseNode/R2 and3API units).
Allstatic+541units passed18.36s. An independent generator execution reproduced
all5selected-error JSON artifacts byte-for-byte. The known-difference record
marks the scoped exit mismatch resolved,while full Native log formatting/OS
side-effect protocol remains uncertified. Other Native error mappings are
still open. This candidate follows the prepared zero-frequency layer while
Root v31 runs. Expected combined counts:1167tests (541unit,67integration,
338differential,221Workers),575contracts;full compatibility remains incomplete.

### Isolated conflicting overwrite flags (excluded from v31)

A270case audit across9two-audio inputs,three mappings,existing/absent output
and five overwrite flag combinations found162exit mismatches.108were-y/-n
conflicts:Native returns234 for either order,including unresolved selected audio.
The isolated continuation now checks conflicts after source/selected-codec
validation and before mux audio rate validation. A Native-only108case fixed
corpus reproduces status,canonical reason and output preservation;independent
cwd regeneration reproduced all3JSON artifacts byte-for-byte.

Node108fresh/fixed cases and workerd/R254fixed cases passed (2tests18.40s).
The54selected-stream regression Node/R2 jobs each also passed (2tests15.81s).
All static checks plus541unit tests passed15.02s. Remaining54overwrite-refusal
cases are explicitly tracked in mp4-overwrite-refusal.json:Native returns0 via
AVERROR_EXIT while Edge returns1or234. No full error-protocol claim is made.
The audited270case prototype now has54status mismatches,all the named refusal
cases. This continuation adds2scoped contracts (577total) and2tests;combined
expected1169tests=541unit67integration339differential222Workers. Root v31 is
still running and unchanged;this candidate must follow zero/Native-exit layers
only after authoritative v31 terminal and Root targeted verification.

### Isolated graceful overwrite refusal (excluded from v31)

The prior54refusal exit mismatches are resolved in MP4copy on built-in Node/R2.
A separate Core ExecutionExit represents graceful termination:exit0,no outputs,
code/message diagnostic,no error field. Ordinary failure bounds remain1..255;
foreign zero-status properties are ignored and cancellation remains1/cancelled.
Optional VFS outputExists is a non-mutating writable-path preflight implemented
by Node(realpath/containment) and R2(head/write-mount policy). MP4 checks source/
selected codecs,conflicting flags,output refusal,then mux audio sample rate.
Atomic no-clobber commit is retained to protect output creation races.

The270case audit now has0status mismatches. Native-only108canonical cases
cover54refusals0,18copies0 and36unset-rate234;independent cwd regeneration
reproduced all3JSON artifacts byte-for-byte. Final8files9tests passed42.60s
(newNode/R2108each,2Core graceful/cancellation units,Node preflight race/security,
oldconflict Node108/R254 and selected-error Node/R254each). Four R2 preflight
controls cover cancellation,head failure,read-only mounts and racing objects.
Allstatic+543units passed14.65s;post-adapter-regression edit typecheck/lint passed.
The adapter regression initially exposed an old authored CLI expectation1;
a fresh Native-n command confirms0,and the updated3files102tests pass5.82s.
Existing zero-frequency Node/R2 regression also passed with rollback controls.

Graceful refusal publishes nothing and preserves old output. Native may create
empty OS output on other mux-header failures while Edge atomic abort does not;
that protocol difference remains explicit. Interactive stdin,full stderr,
general formats,custom VFS without outputExists and production Workers remain
unverified. Scoped contracts579;expected combined1174tests=543unit68integration
340differential223Workers. Candidate follows zero/Native-exit/conflict layers;
Rootv31remainsunchanged and must finish before integration.

### Isolated shared single-output overwrite policy (excluded from v31)

The adapter-neutral assertOutputPolicy helper now serves MP4copy,finitePCM,
rawvideo,BMP image2pipe and configured MP4H264 decoding. It checks-y/-n conflict
234 and no-y existing output graceful0 after input/codec initialization and
before output creation. The VFS existence/cancellation/path/mount protection
and atomic no-clobber publication are unchanged.

Native-only13profiles/130cases cover WAVcopy/encode,AIFF,AU,rawPCM,audioframecrc,
rawvideocopy,videoframecrc,BMPcopy/encode/decode,H264rawvideo/framecrc;defaultEOF,
-n,-y and both flag conflicts,existing/absent output.52conflicts234,26refusals0,
52copies0. Fresh/fixed Node and workerd/R2130each passed (plus17frontendunits:
3files19tests19.22s). Independent cwd regenerated all4JSON artifacts identically.
Allstatic+544units passed15.66s;post-PCM-integration edit typecheck/lint passed.
A prior unit treated conflict as unsupported before any input read;that authored
expectation was replaced by an explicit input-failure-before-conflict unit,
matching Native ordering while keeping generic input exit-code mismatch outside
this scoped contract. PCM integration now checks fresh Native refusal0 and old
output preservation. Existing7files27tests (PCM/WAV/AIFF/AU,BMP,rawvideo,H264CLI)
passed52.87s. MP4refusal/conflict4files4tests passed35.79s after helper extraction.

Positive policy cases assert status/output presence;payload compatibility is
covered by existing differential suites,not inferred from these checks.
Full stderr/interactive/OS failure effects,unsupported validation precedence,
complex/multi-output graph publication and production remain unverified.
Custom VFS adapters require outputExists to obtain early refusal semantics.
Added2contracts581total;expected combined1177tests=544unit68integration341diff
224Workers. This follows the four prepared AAC/exit/conflict/refusal layers;
Rootv31must finish before integration. No full compatibility certification.

### Isolated two-output/default and timed overwrite policy (excluded from v31)

Complex/replay planners retain overwrite/noOverwrite policy in their plans;
execution validates source metadata before checking each output. Graceful exits
are propagated without creating writers,queues,replay execution or physical
spools. Explicit timed commands preflight all source metadata and output policy
before creating stores,across pull/activation/read-frames/queued/scheduled/producer.
ComplexVideoFailure preserves explicit failure statuses when cleanup succeeds;
cleanup failure stays1. A focused unit covers status234/foreign-error/cleanup.
The accepted-storage snapshot test now provides valid input metadata so it still
reaches and verifies the original immutable factory after the new preflight.

Native-only7two-output profiles/140cases cover split/raw/crc/mixed,forced replay,
two-input hstack and repeated physical input binding. Five flags/four existence
masks produce56conflicts234,42refusals0,42copies0. Fresh/fixed default Node140,
timedNode840,defaultR2140 and timedR2840 pass;positive raw/framecrc hashes match.
Independent cwd reproduction matched all5JSON artifacts byte-for-byte.
Native leaves an earlier empty OS file in14late-refusal cases;Edge initial
all-output preflight leaves it absent. This explicit known side-effect difference
prevents full protocol certification.

63second-probe cancel/failure/racing-object controls across3graph paths/default+
6schedulers initially exposed early partial publication in the race. OutputGroup
now rechecks all no-clobber destinations immediately before first publication;
observed collisions abort every stage. Per-destination conditional commit and
publishedOutputs/effects remain necessary for later races:cross-object atomic
commit is not claimed. New unit covers no early commit/complete abort on recheck.
Final Node140+840/group tests passed3files9tests26.53s;Workers980+63controls and
failure-status unit passed2files4tests16.38s. Final allstatic+546units passed
15.23s. Existing complex/multi Node launchers and1134timed backend Native cases/
workerd regression passed4files4tests78.05s before the final no-clobber recheck;
these legacy launchers use explicit-y and do not enter the new recheck branch.
Initial scoped tests found and fixed status loss in ComplexVideoFailure and a
fixture optional-method type error;no Native cases were removed or relaxed.

Added4scoped contracts585total. Expected combined1184tests=546unit68integration
343differential227Workers. Full logs,interactive input,generic failure mappings,
custom VFS without outputExists and production Workers remain unverified.
Rootv31remains unchanged until authoritative completion;candidate follows the
five prepared AAC/exit/overwrite continuation layers. Full compatibility open.

### Isolated initial input absence status (excluded from v31)

Core InputNotFoundError independently models initial VFS absence as an
ExecutionError with input-not-found/path/cause and fixed POSIX Native status254
(AVERROR(ENOENT)=-2). Node maps ENOENT during initial realpath/stat;R2 maps null
initial head. Path/mount/security and other errno errors are not misclassified.
After a Node version-bound handle has been accepted,a missing file during the
next range open is NodeInputChangedError;R2 missing/changed generations remain
InputChangedError. Cancellation retains1/cancelled even with the typed error.

Native-only14profiles/280cases cover missing file/parent,5overwrite flags and
existing/absent output;all254precede conflict/refusal and leave outputs intact.
Actual Node280 and timed rawvideo120 across6schedulers,typed-error unit and
post-open Node deletion control passed4files4tests32.27s. Workerd/R2280+120and
post-open R2deletion control passed1file2tests3.39s. No stores/writers are
allocated on initial absence. Independent cwd reproduced all4JSON artifacts
byte-for-byte. Final allstatic+547unit tests passed17.92s. Existing Node/R2
adapter and MP4CLI regressions passed3files102tests6.10s.

Only initial absence is mapped;other errno/malformed-data/failure mappings,
full stderr,Native descriptor side effects,custom VFS and production remain
unverified. The known-difference record carries these limits. Added4contracts
589total;expected combined1190tests=547unit69integration345diff229Workers.
Rootv31has now passed differential and is runningWorkers;Rootunchanged until
terminal. This continuation follows the six prepared overwrite/AAC layers.
Full FFmpeg compatibility remains incomplete.

### Isolated missing local output parent and safe group status (excluded from v31)

OutputParentNotFoundError independently represents missing Node writable parent
as output-parent-not-found/path/cause/254. Node outputExists/openWrite share
parent validation;policy invokes writable-path validation even with-y. Conflicts
remain234 before parent errors;parent errors precede mux AAC sample-rate failure.
OutputGroupError propagates typed status only with successful cleanup and no
opened stages or every stage confirmed aborted. Active writing/prepared,
published/uncertain/committing/cleanup-failed states retain1 and explicit effects.

Native-only26profiles/260cases include14finite/MP4 profiles and12unresolved AAC
rates,two missing parents and5flag modes:156ENOENT254/104conflicts234. Actual
Node fresh/fixed statuses/reasons/no parent creation pass (3files3tests38.91s
including status-safety unit and parent-deletion integration). Independent cwd
reproduced all4JSON artifacts. Focused final safety3files9tests passed768ms;
full allstatic+548units passed15.87s. Existing Node/R2 single/multi-output and
runtime/adapter regressions passed5files106tests22.72s. The final safety tightening
only permits confirmed aborted/no-stage effects;new unit rejects every active
or uncertain state. Existing safe cases/other runtime behavior are unchanged.

R2 keys are not local directories;directory emulation is not claimed. Other
errno/log/OS/production/custom-adapter behavior remains unverified. Added1scoped
contract590total;expected combined1193tests=548unit70integration346diff229Workers.
Dynamic test registration collected exactly these counts and all590contract
names resolve once;this is registration evidence,not a full execution report.
Rootv31stillrunningWorkers,sourceunchanged. Candidate follows seven prepared
layers and must wait for authoritative v31 terminal before Root integration.
Full FFmpeg compatibility remains incomplete.

### Root v31 terminal;128-file exit/I/O continuation integrated

Root v31 session87656 exited0. Evidence
.build/evidence/2026-11-22T08-44-55.541Z-e40e571e-057d-43b0-bfc2-9f960a42f05c/
finished2026-11-22T09:59:11.528Z with1159tests (538unit,67integration,335diff,
219Workers),570contracts and14gates passed. Source/reference stable;full
compatibility remains uncertified. The prior59-file AAC integration receipt
now records this full v31 pass.

After authoritative completion,the eight prepared zero-frequency/Native-exit/
overwrite-conflict/graceful-refusal/shared-policy/multi-output/input-open/
output-open layers were integrated as128unique files. The integration driver
verified terminal report,source/reference identities,all Root-base/staged hashes,
and backups before copying;receipt output-open-integrated.json and backup
pre-output-open-integration retain evidence. Reports/generated capabilities
were excluded. Main Root allstatic+548units pass17.00s;23targeted files/37tests
pass162.48s,covering every new differential/Workers family,the three new Node
adapter integrations and existing PCM/MP4CLI integration behavior.

Current expected full counts1193tests=548unit70integration346diff229Workers,
590contracts. Dynamic registration resolves every named contract once,but is
not a substitute for the next full execution. Full v32 starts after this record;
Root source/docs/tests/tools/compat/config remain frozen until its terminal.

An ignored12case unprivileged permission investigation found8status differences:
Native EACCES243 versus generic1 on unreadable input/unwritable absent-output
parent;Native-y243 versus atomic replacement0 for an unwritable existing file;
and Native-y0 versus staging failure1 for a writable existing file in a
non-writable parent. These findings are recorded in permission-audit/next-work
and are not a promoted compatibility fixture. Permission policy and the Native
in-place/atomic-replacement boundary remain unfinished. Other codec/filter/
protocol/production/FATE/license/resource goals are also incomplete.

### Isolated Node permissions continuation (excluded from v32)

The unprivileged12case audit originally found8status differences. Initial Node
read access is now verified by opening/statting/closing a descriptor before
accepting the version-bound handle. Initial EACCES maps to PermissionDeniedError
with operation/path/cause/243;later revocation remains NodeInputChangedError1.
outputExists accepts optional WriteOptions and snapshots overwrite before I/O.
Existing-output refusal0 precedes access checks;with-y,target W_OK precedes mux
header validation. Staging parent capability is deferred until writer opening,
so12invalid AAC mux-rate cases keep Native234 rather than an early capability
failure. A cleanly aborted/no-stage OutputGroup lets runtime-blocked reasons
through;cleanup failure retains explicit publication/cleanup effects instead.

Native-only26profiles*4permission modes*5flags=520cases. Final comparison records
506exact status matches,14explicit Native in-place success/Core atomic runtime-
blocked1differences,and0unexpected failures. The14cannot atomically replace a
writable existing file inside a non-writable parent under this adapter;caller
permissions are never changed.12same-status AAC failures still have different
OS effects (Native truncates,Edge preserves). Every case is retained;full
permission/protocol conformance is not claimed. Privileged/root execution fails
rather than silently skipping owner-mode checks.

Final canonical4files11tests passed84.63s (520fresh/fixed plus permission/unit/
adapter and output-group controls). Independent cwd reproduced all4Native JSON
artifacts identically. Existing6files116tests passed37.62s. Accepted-policy
snapshot and final output-group/R2 regressions4files13tests passed52.79s.
Final allstatic+550units passed29.59s. Dynamic registration resolves591contracts
once across1197tests=550unit71integration347diff229Workers;registration is not
full execution evidence. The new comparison contract explicitly names506matches
and14retained capability differences. Other errno/ACL/symlink/ownership/log/
descriptor/custom-adapter/R2policy/production behavior remains unverified.

Rootv32 remains frozen and is running differential after integration passed.
This candidate is excluded from that run and must wait for authoritative v32
terminal before integration. Full FFmpeg compatibility remains incomplete.

### Isolated initial intermediate non-directory path component (excluded from v32)

PathNotDirectoryError retains read/write operation,path,cause and fixed POSIX
ENOTDIR236. Node maps initial realpath/probe and initial staging-open failures;
initial staging ENOENT/EACCES also retain typed254/243 without losing cleanup
uncertainty. Once an input version is accepted,a component replaced by a file
remains NodeInputChangedError1. No directory-like path is silently read as media.

Native-only26profiles*2operations*2intermediate-file depths*5flags=520cases:
416ENOTDIR236/104output-conflicts234. Input traversal failure precedes conflict;
output conflict precedes traversal,and invalid AAC mux headers are later. Every
fresh/fixed Native/actual Node status,canonical reason and blocker/output/stage
preservation matches (3files3tests84.05s including typed-status/cancellation unit
and adapter/post-open path replacement/earlier-stage cleanup integration).
Independent cwd reproduced all4Native JSON artifacts. Allstatic+551unit tests
passed19.88s;existing Node/R2/permission regressions6files105tests passed9.83s.

Added1scoped comparison contract592total. Dynamic registration resolves all
592once across1200tests=551unit72integration348diff229Workers;registration is
not full execution evidence. EISDIR/input itself a directory,trailing slash,
other errno/ACL/symlink/ownership/log/descriptor/custom/R2prefix/production
behavior remain unverified. The prior14atomic-permission status differences
remain explicitly open. This continuation follows the frozen Node permission
candidate;Rootv32remains unchanged and running differential. Integration must
wait for authoritative v32 terminal. Full FFmpeg compatibility is incomplete.

### Isolated output directory and significant trailing slash (excluded from v32)

OutputIsDirectoryError carries path/cause and fixed POSIX output EISDIR235.
Existing output directory defaultEOF/-n refuses0 before write validation;-y
fails235 before mux headers. Node preserves trailing separator intent:a regular
input/output file with slash fails236;missing trailing-slash output directory
fails254 rather than creating a regular file. Canonical containment is verified
before trailing-alias metadata inspection. Initial and repeated writer type
validation protect existing directory contents;group cleanup remains explicit.

Native-only26profiles*5directory/slash scenarios*5flags=650cases:104refusals0,
52EISDIR235,78ENOENT254,208ENOTDIR236,208conflicts234. Initial canonical3files3tests
passed83.03s. After containment hardening,final650fresh/fixed/actual Node cases,
status/cancel unit and adapter late-directory/cleanup/root-escape controls pass
3files3tests228.85s under concurrent full-report load. No timeout or expected
status was relaxed. Independent cwd reproduces all4Native JSON artifacts.
Allstatic+552units passed18.31s;Node/R2 regressions6files105tests passed7.98s.

Added1scoped contract593total;expected combined1203tests=552unit73integration
349diff229Workers. Dynamic registration is collected separately;it is not a
full test execution report. Input itself a directory,full symlink/ACL/ownership/
descriptor/OS races/other errors/R2prefix/production remain unverified. Prior
14atomic-permission status differences remain open. Rootv32sourceunchanged and
runningdifferential;this continuation follows the frozen permission/path-type
candidates and must await authoritative v32 terminal before integration.
Full FFmpeg compatibility remains incomplete.


## Initial directory read/discovery continuation

The prepared Node filesystem parent has been extended in an isolated candidate with immutable/bounded execution diagnostics,typed accepted-input read errors,and scoped directory discovery semantics. Fixed Native corpus:1,932cases,all statuses matched;1,600exact-output cases;332known cases/386output differences retained byID. Independent regeneration matched allthreeJSONfiles. Default+six timed graph routes passed2,520executions;automatic/mapped selection passed72timed executions. Ordinary raw multi-input/output normalization now uses the bounded replay engine;duplicate-path generation mutation fails without publication.

Allstatic checks and555unit tests passed. Scoped local workerd regression passed3files/5tests;the new ordinary selection route also passed the1,369simple-video cases and42selector boundaries. Eleven scoped/API contracts are registered (604total;expected1,214tests). Dynamic collection resolved1,214tests and604contracts withzero missing/duplicate names;this is registration evidence,not execution. Parent-filesystem regressions and actual Root full-suite execution are checked separately. This continuation is not a full FFmpeg compatibility or production certification. Headered midstream xerror policy,general read failures,non-bitexact metadata and retained atomic-publication differences remain open;the project-wide codec/filter/protocol/FATE/resource/license goals remain unchanged.


## Root v32 passed; four continuations integrated for v33

Authoritative v32 finished2026-11-22T11:39:11.690Z:1,193tests(548unit/70integration/346differential/229Workers),590contracts and14gates passed;source/reference stable;compatibilityCertified=false. The prior isolated permission,path-type,output-directory and initial-directory-read candidates are now integrated through a guarded77-file copy with backup and unchanged-base/source hashes.

The current Root expects1,214tests(555unit/80integration/350differential/229Workers)and604contracts. Dynamic registration resolves every contract exactlyonce;it does not execute tests. Parent filesystem scoped regression passed1,690Native cases,retaining14atomic-permission status differences;the new1,932-case directory corpus retains332output-difference cases. Root static/targeted validation and full v33 are pending. These records do not claim full FFmpeg conformance or production readiness;all earlier project-wide implementation and audit requirements remain open.


## Isolated reference serialization metadata continuation (excluded from v33)

Rootv33 remains frozen while a dependent candidate addresses default encoder metadata. The explicit low-level metadataProfile selects the fixed Lavf63.1.102 serialization identity;CLI paths select it and suppress metadata for outputbitexact. Low-level defaults retain their prior behavior. BroaderNative comparison exposedandresolved WAV canonical masks,float fmt form,emptyfact sentinel,and H264 outputfflags-bitexact,without removing failures. The336Native-case matrix passes462default/timed executions with complete outputbyte equality;independentNative regeneration matches3JSONfiles.

The original1,932directory corpus is unchanged:allstatusesmatch,exactoutputcasesincrease1600->1632,andknownoutputcases332->300(386->354outputs). The32resolved IDs remain in the known-difference record. Software-line normalization was removed from the existing audio CLI differential. API snapshot/bounded-write/cancel/abort controls pass. Source provenance and LGPL component notice are recorded. Valid headered xerror/midstream/generalmetadata/RIFF/RF64/allplatform/production and broaderproject goals remain incomplete. Full Root integration and validation of this continuation have not occurred.


## Isolated Node launcher build-cache continuation (excluded from v33)

Rootv33integration completed79tests withone60,000ms timeout in the unchanged256-case labelled Node launcher test;the full runnercontinues differential withRootsourcefrozen. This independent candidate caches compiled launcher code by workspace/configuration/toolchain identity with artifact-digest validation and atomic temporary writes. It retains per-invocation arguments,filesystem construction,codec verification and media execution. Missing/retargeted workspace links and unavailable caches use fresh compilation;module evaluation failures are not replayed.

Four independent-process controls pass. The original256case test passes without removing cases,changing Native expectations or raising its60second limit;scoped H264CLI also passes. Alternating12-pair small-command wall-time measurement averaged97.23ms baseline vs67.26ms cached,not production media throughput. Typecheck/lint/boundaries and555unit tests pass. Fourhost-tool contracts bring this independent candidate to608contracts/expected1,218tests(555unit/84integration/350differential/229Workers);it has not been composed with the separate reference-metadata continuation or integrated into Root. Fullgoal/runtime/production/resource/license requirements remain incomplete.


## Composed metadata and launcher candidate; timing failure retained

The two isolated continuations are composed against the frozenv33Rootbase. Shared README/status appendices were merged without losing either history;contracts were merged byID,retaining the updated300-case known-output scope and all distinct additions. Current proposal:1,223tests(558unit/84integration/352differential/229Workers),613contracts. Actual cached Node CLI audit passed all336fixedNative metadata outputs;the same audit is now a persistent differential contract.

Combined static/unit checks passed before that added contract;its typecheck/lint passed afterward. The combined functional run recorded6passes andone69487.55ms timeout in the unchanged256-case labelled test with60000ms limit while multiple heavy suites/audits were concurrent. That failure remains authoritative scoped evidence and has not been waived. No additional heavy tests are started until the ongoing84-test cache-parentintegration finishes. Rootv33also retainsits79pass/1timeout integration result while its remaining suites run. This candidate is not ready for promotion or full conformance.

## Integrated metadata, launcher and WAV remediation; v34 pending

Root v33 is terminal **failed**: 555 unit, 350 differential and 229 Workers
tests passed; integration passed 79/80 with the unchanged 256-case labelled
Node launcher test exceeding its 60-second deadline. Source and Native
reference artifacts remained stable. No timeout or case count was relaxed.

The metadata/cache candidate's separate full integration run passed 78/84.
Its six failures were obsolete minimal WAV header and fixed PCM-offset
expectations in `ffmpeg.test.ts`. That full run remains failed. The repaired
12-test file compares whole WAV output against the pinned Native reference
and retains independent PCM-value, empty-payload, transaction and overwrite
assertions. The labelled case passed at 58.832 seconds in that candidate run,
which is close to the deadline and is not proof of robust timing margin.

The integrated 52-file continuation adds the explicit reference metadata
profile, verified workspace launcher cache, normal-compliance high-mask WAV
serialization and contradictory input-mask fallback. Fixed Native evidence
includes 336 metadata cases, 14 high-mask cases and 72 layout/guessing cases.
All 86 WAV cases also run inside actual workerd with bounded I/O and full
byte/status/diagnostic/output-publication checks. Relevant upstream component
notices are retained; project-wide distribution auditing remains open.

Before Root integration, final production bytes passed all 559 unit tests,
seven metadata regression tests (including all 336 independent Node CLI
comparisons), and 95 targeted Workers tests. The final 1,229 registered tests
and 619 contracts resolve exactly once; registration is not execution.
Root checks and fresh full v34 validation remain required. No full
compatibility, arbitrary-layout, general metadata, production deployment or
release-readiness claim follows from this scoped remediation.

Root targeted validation passed all 559 unit tests and 21 functional checks.
A Node24-only fixture cleanup failure was corrected by unlinking a directory
symlink with `unlinkSync`; the initial failed report remains retained. This
changes test cleanup only. Fresh full v34 execution is the next evidence gate.

## v34 terminal evidence and bounded Native differential execution

The v34 full development validation failed: 1,225/1,229 tests passed, with
three differential timeouts and one Workers signed-video-time timeout. Source
and reference hashes remained stable. Failed evidence is retained.

The resize (18,816 comparisons) and format-negotiation (10,080 comparisons)
matrices now run up to two independent Native CLI processes with immutable
case-local inputs and awaited cancellation/close. Original matrix domains, CLI
arguments, byte assertions and 180/120-second deadlines are preserved. Separate
candidate runs passed in approximately94/40seconds; no full validation pass is
claimed. Four host process-lifecycle unit tests increase expected Root tests
to1,233 (563unit,84integration,356differential,230Workers), retaining619scoped
contracts. Full Root verification remains required.

## Default-layout layer integrated after scoped validation

The current candidate combined all18default-layout files with the bounded
Native oracle changes. Its type/declaration/lint/boundary checks,565unit tests,
9selected differential tests and96Workers tests passed. New contracts retain
all512Native API/CLI outputs and512workerd cases. The prior private queue
failed under Vitest default5seconds because it omitted the preexisting Root
differential default30seconds; that failure remains recorded. The current
validation uses the existing canonical setting, with no package-script changes
or changes to explicit case deadlines.

The18files are now integrated. Expected current Root coverage is1,238tests:
565unit,84integration,358differential,231Workers, with624scoped contracts.
This requires fresh full validation. v34 remains failed; neither scoped passes
nor a1.0release would establish unconditional FFmpeg compatibility.

## Small R2 output staging allocation

Actual workerd observation found that257bytes of output retained a5MiB staging
buffer before this change. Small writes now start at no more than4KiB, bounded
by the output byte limit; growth is limited to min(partBytes,maxOutputBytes).
The configured multipart boundaries, exact bytes and commit behavior remain
the same. Four new workerd cases cover output budgets, small writes, growth
and a5MiB+17byte two-part output. Worker peak memory is not certified.

The subsequent full v35 validation passed1,242tests=565unit+84integration+
358differential+235Workers and624scoped contracts. Prior failed runs remain
failed. The passing run does not isolate staging allocation as the cause of
the previous signed-video-time timeout.


## Parallel codec and CLI integration after v35

The dynamic workflow now adds a bounded libFLAC Wasm decoder, real Core external
memory reservations, FLAC copy to framecrc and decoded PCM/WAV/framecrc through
the public backend and Node launcher. Use `--flac-wasm <module>` before `--`;
the launcher verifies the pinned module size and SHA-256. The reproducible
[codec recipe](../../tools/codecs/flac/README.md) produced two identical fresh builds.

Public parser flags 0, 1, 4096 and 4097 now have finite caller-timestamp traces
against 32 independent Native invocations. An additional 118 Native invocations
characterize header scoring and AVIO schedules; AVIO observations are evidence,
not a claim of public AVIO parity. Actual local R2/workerd checks cover 78 clean
decoder inputs with six lifetime controls and 342 decoded backend outputs with
four transaction controls. Final combined validation is recorded separately
from historical v35.

The earlier statements above that decoder and CLI routes were unimplemented
describe their historical snapshots. Current decoding remains partial: malformed
libFLAC/Native differences, metadata preservation, selected pictures, seeking,
resampling, multiple outputs and additional muxers remain open. See
[the CLI scope](../../compat/behavior-specs/flac-decode-cli/README.md).


## Hermes parallel implementation and integration

A pinned `lingjiuu/hermes-dynamic-workflows` installation now runs four real
implementation children on the existing source, with separate file ownership.
This replaces the earlier external Codex workflow. Its configured ceiling is
32 concurrent children and 1000 cumulative calls; the current implementation
wave used four workers, followed by independent source reviews.

The FLAC decoded backend now streams AIFF/AU using existing bounded muxers.
Finite decoded-frame prefixes and unknown-total inputs use sequential counting
and output passes, with a single real 16 MiB decoder reservation at a time.
Shared stream selection handles ordered, optional and negative maps and exact
picture identities in copy and decode paths; unsupported selected pictures and
decoded duplicate streams fail before publication.

Root combined validation after integration passed 1,404 tests in 21 files,
including 504 expanded Native byte comparisons on actual local R2/workerd and
10 AIFF/AU rollback controls. Four TypeScript configurations, declarations,
ESLint and package boundaries passed. A further 103 stable decoder/Core checks
and 158 existing route/parser/Workers regressions passed separately. These
are scoped checks rather than a new frozen full-project compatibility report;
v35 remains historical. Known malformed libFLAC/Native recovery differences,
seeking, resampling, tag/chapter output, multiple decoded outputs and general
AVIO semantics remain open. No capability was promoted to full conformance.

Independent final source review found two concrete defects: AIFF default
attached-picture selection and missing pre-output WAV size validation. Both
were corrected before the final 1,404-test run. Native pictured-FLAC evidence
shows automatic AIFF selects a PNG encoder (unavailable in the pinned build);
the public backend explicitly rejects selected pictures instead of silently
dropping them. `-vn` and audio-only maps preserve exact Native AIFF bytes. A
shared allocation-free WAV header preflight now uses the same metadata/bitexact
profile as muxing and rejects oversized declared totals before output opens.
This adds a preflight API, not RF64 support.

### Parallel FLAC extension integration (2026-11-23)

A 32-agent Hermes implementation/evidence wave and a 21-agent repair wave
expanded finite FLAC time selection, mono/stereo remix, explicit scalar rate
conversion, bounded audio filters, extended map selection, and native FLAC
packet copy. The first wave had 10 structured reports and 22 timeouts; the
repair wave returned all 21 reports. Agent completion is not conformance proof.
Three scoped final workers repaired configured-empty padding and profile-aware
acceptance. Empty configured `apad` now produces the Native seven silent samples.

Default and scalar Native evidence remain separate, including 24 resample
output differences and explicit fused/separate floating-point arithmetic.
The public local workerd/R2 matrix covers 145 cases: 80 exact outputs, 46
explicit unsupported cases and 19 Native error comparisons, plus six atomic
output fault controls. Five actual Node launcher cases cover the public route.
Native remix evidence now retains all 60 rows and the original partial-run
failure/over-budget history rather than replacing it with a success claim.

Input seeking, selected-picture encoding, chapter serialization, arbitrary
filter/rate placement and rate-changed framecrc packet boundaries remain open.
No full-project capability certification or historical report was promoted.

Final scoped acceptance: **2,865/2,865 tests passed across 71 FLAC and WAV
prevalidation files, zero skips**. All four TypeScript configurations,
declaration generation, ESLint and package boundary checks passed. All nine
new scoped test-contract names resolve to passed assertions in that run.
This is a fresh scoped result, not a replacement full-project report.

### Modal CPU validation (2026-11-23)

Added an ephemeral Modal Linux x64 validation runner with explicit source
allowlists, immutable SHA-256 manifests, 1–16 shards, two CPU cores and 4 GiB
per container, bounded timeouts and zero automatic retries. No credentials or
Darwin binaries are uploaded. Recorded-fixture FLAC unit acceptance and fresh
Linux Native compatibility remain distinct.

Actual cloud runs passed all 213 portable and 724 FLAC unit tests. For the same
FLAC source snapshot, 1 shard took 14.60 seconds and 16 shards took 9.15 seconds
from map submission through result collection (observed peak 12 inputs).
This approximately 1.60× result excludes image build/upload and is not a local
Mac speedup or a full-project performance prediction. Early startup and omitted
helper failures remain recorded separately. See [Modal validation](modal-validation.md).

### Timed FLAC pointwise filters (2026-11-23)

The public FLAC transform now combines scoped time selection with `anull` and
constant `volume` chains when no explicit output rate is supplied. Existing
scalar-rounding requirements and the bounded trim/filter/encode passes remain
in force. Buffering/rate/timestamp-changing filters and timed explicit `-ar`
remain rejected pending Native scheduling work; input seeking is unchanged.

Pinned Native evidence contains 24 unique input-plus-argv scenarios (four input
hashes), retained as 36 actual captures including 12 repeats. Public in-process
and actual Node CLI acceptance match the recorded bytes. Local workerd/R2 without
Node compatibility runs the same captures, five rejection controls and three
atomic-output fault controls. See [timed filter evidence](../../compat/behavior-specs/flac-timed-filters/README.md).

The updated Modal FLAC unit suite passed 741/741 tests across 26 files on Linux
with 16 shards. This tests TypeScript behavior and recorded fixtures, not a fresh
Linux Native oracle or remote Workers execution. The three new test contracts
remain explicitly scoped; no complete feature certification is asserted.

Final scoped regression passed **2,926/2,926 tests across 74 files, zero skips**.
All four TypeScript configurations, declaration generation, ESLint and package
boundary checks passed; all three new contract names resolve to passed
assertions. Modal runner safety tests also passed 13/13. This is scoped FLAC
and WAV prevalidation evidence, not a full-project compatibility certification.

### Native-FLAC copy duration (2026-11-23)

Compressed FLAC copy now supports scoped input/output `-t` and `-to` with zero
or absent seek. It retains whole packets whose Native-style microsecond DTS
estimate precedes the recording-time cutoff. Input/output limits intersect,
`-t` overrides `-to` within its option group, frame limits still apply, and
`-t 0` writes metadata only. Original STREAMINFO/MD5 are retained as in Native;
this does not implement sample-accurate trimming or nonzero seeking.

Native evidence contains 38 command captures (34 successful, four invalid),
plus one recorded source preparation, for 39 Native calls. The 44.1 kHz case
confirms timestamp rounding before comparison at 4,353/4,354/4,355 microseconds.
All 34 successful output byte comparisons pass without decoder configuration
at a 2 MiB budget; one actual Node launcher and actual local R2/workerd pass.
Four invalid Native cases are rejected, but Native exit234 parity is not
claimed. See [copy duration evidence](../../compat/behavior-specs/flac-copy-duration/README.md).

Modal ran the updated FLAC unit suite: 769/769 tests across 27 files passed
with 16 shards (13 observed concurrent inputs). This remains Linux unit and
recorded-fixture validation, not fresh Linux Native or remote Workers proof.

Final scoped regression: **2,999/2,999 tests across 77 files passed, zero skips**.
All four TypeScript configurations, declaration generation, ESLint and package
boundary checks passed. Four new scoped contracts resolve to passed assertions,
and Modal runner safety tests passed 13/13. Historical full-project certification
remains unchanged.

### Time selection with scalar FLAC resampling (2026-11-23)

The decoded FLAC transform now permits scoped time selection with an explicit
output sample rate and optional `anull`/constant `volume`. Input `-t`/`-to`
truncate source audio before FIR, while output `-ss`/`-t`/`-to` select samples
after FIR at the destination rate. This preserves the preceding input history
for output seeking and uses actual resampler EOF rather than scaling declared
STREAMINFO totals. The existing same-rate route is preserved.

32 unique pinned scalar Native commands cover 16/24-bit known/unknown totals,
11025/48000/4000 Hz, raw/WAV/AIFF/AU, short input, zero duration, past/near EOF,
independent limits and volume. All exact public and actual Node CLI comparisons
pass. Actual local R2/workerd without Node compatibility covers all32 rows,
five unsupported-policy controls and three atomic-output fault controls.
See [time/rate evidence](../../compat/behavior-specs/flac-timed-rate/README.md).

Changing-rate framecrc and decoded frame limits, buffering/rate-changing filter
placement, timed aformat, negative output timestamps and nonzero input seeking
remain open. The scalar profile is explicit; generic CPU arithmetic and full
architecture conformance are not certified by this scope.

Final scoped regression passed **3,052/3,052 tests across 80 files, zero skips**.
All four TypeScript configurations, declaration generation, ESLint and package
boundary checks passed, with all four new scoped contract assertions resolved.
Modal passed 782/782 tests across 28 unit files in16 shards; runner safety tests
passed13/13. Historical full-project certification remains unchanged.

### Timed FLAC sample-format constraints (2026-11-23)

Time selection now combines with singleton `aformat=sample_fmts=…`, `anull`
and constant `volume` at unchanged output rates. The existing format converter
and Core reservations cover all10 packed/planar u8, s16, s32, flt and dbl
representations. Exact planar packing and pre-source memory admission are
covered by new unit cases. Changed-rate aformat and general format/rate/layout
negotiation remain open.

36 Native command captures retain32 supported sample-format scenarios and four
Native-positive rate/layout-constraint gaps. The supported outputs match in
public integration, actual Node CLI and actual local R2/workerd without Node
compatibility. Four unsupported controls and three atomic-output fault controls
preserve previous output. The four retained constraint gaps are not counted as
byte compatibility successes. See [aformat evidence](../../compat/behavior-specs/flac-timed-aformat/README.md).

Modal passed802/802 tests across29 unit files in16 shards. This is recorded-
fixture/unit validation on Linux, not fresh Linux Native or remote Workers
certification. Existing full-project compatibility status remains unchanged.

Final scoped regression passed **3,115/3,115 tests across83 files, zero skips**.
All four TypeScript configurations, declaration generation, ESLint and package
boundary checks passed after fixing a test-only implicit-any error. All four
new scoped contract assertions resolve to passed tests; Modal runner safety
tests passed13/13. Historical full-project certification remains unchanged.


### FLAC singleton aformat with scalar rate conversion (2026-11-23)

Singleton sample-format constraints now combine with output `-ar`, optional
constant volume and scoped input/output time windows. Automatic FIR insertion
follows the negotiated format boundary. For boundary-zero conversion Native
places rate conversion before input recording-time trim; other boundaries
retain source-rate input trim. Downstream sample width bounds FIR chunks while
preserving source frame admission and separate Core filter/FIR reservations.

36 independent pinned scalar Native captures include32 exact public Node and
actual local R2/workerd outputs and four explicit double-output precision gaps.
The latter reject before publication; their cause is not conclusively proven.
AU integer output retaining a double intermediate remains covered by exact
comparisons. General format/rate/layout negotiation, mixed channel conversion,
changing-rate framecrc/frame limits and buffered-filter scheduling remain open.
See [evidence](../../compat/behavior-specs/flac-aformat-rate/README.md).

Modal passed815/815 tests in30 unit files across16 shards (actual peak10
containers). This is Linux unit/recorded-fixture evidence, not fresh Linux
Native or remote Workers certification. Runner safety tests passed13/13.

Final scoped regression passed **3,172/3,172 tests across86 files, zero skips**.
All four TypeScript configurations, declarations, ESLint and package boundary
checks passed. Four new scoped contracts resolve to passed assertions. Existing
full-project capability/conformance certification remains unchanged.


### FLAC identity rate/layout aformat constraints (2026-11-23)

Singleton `sample_rates`/`r` and canonical mono/stereo `channel_layouts`/`cl`
constraints now pass when they agree with the current filter-stage metadata.
They combine with sample-format constraints, volume and time windows. No implicit
rate or channel conversion is invented. Metadata validation follows asetrate and
inserted FIR boundaries, checks actual frames as well as configured input, and
rejects unconfigured empty constrained streams. Generic PCM preflight runs before
opening output even when zero-duration output never pulls the encoder generator.

The existing timed-aformat36 rows now all match public Node and actual local
R2/workerd byte for byte; the four former identity-constraint gaps have been
closed. A new corpus adds16 independent pinned Native captures covering pure
constraints, aliases, optional formats, volume order and zero output duration.
Actual CLI, four mismatch-policy controls and three R2 output-fault controls pass;
Native error text/status parity is not claimed. General candidate negotiation,
implicit conversion and the preceding double-output precision gaps remain open.
See [identity-constraint evidence](../../compat/behavior-specs/flac-aformat-constraints/README.md).

Modal passed839/839 FLAC unit tests in31 files and213/213 portable tests in51
files, each in8 shards. All four TypeScript configurations, declarations, ESLint
and package boundary checks passed; Modal runner safety tests passed13/13.

Expanded regression covered **3,774 tests across223 files**, including every unit
file plus scoped FLAC integration/Workers and PCM constraint preflight. The first
run passed3,771 and exposed three old WAV syntax tests whose undeclared inputs
were now magic-probed before WAV validation. Those test fixtures now explicitly
declare `-f wav`; the complete affected17-test file passes after the correction.
Combined final assertion coverage is3,774/3,774, zero skips. Both original failure
and focused rerun reports are retained in `.build/flac-aformat-constraints`;
this is not represented as one clean full-suite invocation. Final test typecheck
and targeted lint pass. Four new scoped contracts resolve to passed assertions.
Historical full-project capability/conformance certification remains unchanged.


### Timed FLAC finite padding and reframing (2026-11-24)

Time selection now combines with finite `apad` and `asetnsamples` at unchanged
sample rates, optionally with sample-format constraints and constant volume.
Input recording time trims before user buffering; output seek/duration selects
the filtered stream afterward, including silence beyond the original decoded
EOF. Output trimming preserves post-filter frame boundaries, and frame limits
apply to those surviving frames. The existing sequential prepass and Core
filter/trim reservations remain in use; media is not buffered as a whole.

24 independent pinned scalar Native captures match public Node, actual CLI
and actual local R2/workerd bytes across raw/WAV/AIFF/AU/framecrc. Four negative
scheduling controls and three sentinel-preserving output-fault controls pass.
The framecrc cases prove23/64/64/10 surviving sample boundaries and the two-frame
limit23/64. Rate-changing buffering, timed asetrate, nonzero input demux seeking
and general scheduling remain open. See [buffering evidence](../../compat/behavior-specs/flac-timed-buffered/README.md).

A separate metadata preflight closes a zero-frame constraint hole: counting
with `-frames:a 0` bypasses the transformation iterator, but aformat rate/layout
constraints are now checked from prepared stream metadata before counting or
opening output. Identity-constraint acceptance retains16 Native exact cases
and now eight mismatch-policy controls, including zero duration and zero frames.
These policy controls do not certify Native diagnostic/exit-status parity.

Modal passed842/842 tests across32 FLAC unit files in16 shards (actual peak5
containers). All four TypeScript configurations, declarations, ESLint and
package boundary checks passed. Runner safety tests passed13/13. Historical
full-project capability/conformance certification remains unchanged.

Final scoped regression passed **3,293/3,293 tests across95 files, zero skips**
in one clean invocation. Five new scoped contracts resolve to passed assertions.
The source/reference hashes and raw reports are retained in
`.build/flac-timed-buffered/receipt.json`. This scoped run does not replace the
historical full-project conformance report.


### Persistent whole-command media jobs (2026-11-24)

Design section11 now has a first persistent execution path in
`@edge-ffmpeg/runtime-cloudflare/jobs`, with a Workers-only Durable Object export.
One SQLite DO owns one job. Immutable specifications pin arguments, object
ETag/version/size, implementation version, a single-command WorkUnit descriptor
hash, resource budget and retry/lease policy. SQL state and alarm updates share
one transaction. A repeating outbox sends Queue messages after commit and
recovers failed dispatch or expired execution. Namespace/job-ID mismatches and
changed resubmission specifications are rejected.

Generation/token/expiry leases fence heartbeat, cancellation, failure and
finalization. Actual FFmpeg execution reads only declared pinned sources and
writes immutable attempt objects. A succeeded DO record atomically publishes
artifact pointers; stale attempts cannot replace a shared R2 output. Lost success
responses reconcile persisted terminal state without deleting the winner's
objects or rerunning its command. A conservative multipart/read/write envelope
is subtracted before the remaining resident budget is supplied to FFmpeg.

Actual local workerd tests use SQLite, Queue and R2 bindings without Node
compatibility. They cover duplicate requests, real Queue delivery, full runtime
restarts with running/completed states, lease expiry, stale finalization,
cancellation during backend execution, success response loss, changed content
and same-content replacement versions, implementation pins and retry exhaustion.
PCM/volume/WAV output matches independent single-Worker execution byte for byte;
this is orchestration parity rather than fresh Native media conformance.
See [durable job usage and boundaries](durable-media-jobs.md).

Final regression passed **1,952/1,952 tests across181 files, zero skips**, including
all unit tests and the durable-job, R2 buffer and existing runtime Worker suites.
The initial run's one stale fault-injection expectation is retained alongside
the final clean run: the API now returns reconciled terminal state after a lost
success reply rather than propagating the injected error. A fixture-only triple
slash lint failure was corrected with explicit generated-Env inclusion in the
Workers TypeScript configuration. All four type configurations, declarations,
ESLint and package boundaries then passed. Four new runtime contracts resolve
to passed assertions. Modal passed244/244 portable tests across53 files in16
shards (actual peak9 containers), with14/14 runner safety tests.

This is whole-command replay, not codec/filter/Wasm state checkpointing. Workflows,
media-graph partitioning, merge workers, serialized component continuation and
automated orphan-artifact garbage collection remain open. Private attempt objects
are retained when outcome is uncertain. The coordinator and bucket bindings are
trusted application capabilities; the test control API is not a production
service. No deployment, remote CPU/peak-memory certification or broad capability
promotion was performed. Historical full-project conformance remains unchanged.

### Explicit whole-command Workflows DAG (2026-11-24)

Cloudflare Workflows now orchestrates an explicit bounded DAG of whole-command
jobs. Independent ready nodes are submitted up to the configured active limit;
dependencies inherit exact committed parent generations. Durable steps derive,
submit, poll and finalize. Atomic expected-spec cancellation creates tombstones
for delayed submissions and preserves conflicting existing jobs. All-success
results publish an immutable, content-verified R2 manifest. See
[usage and limitations](media-workflows.md).

Actual Workflows/Queue/SQLite/R2 acceptance passes a three-node dependency graph,
byte equality with independent execution, serial/parallel readiness bounds,
completed-result restart persistence, queued-peer failure cancellation, late
submission fencing and foreign-spec preservation. Local CPU overlap and automatic
in-flight Workflow resumption across a runtime restart remain unverified.
External platform termination does not automatically cascade to child jobs.

Regression passed **1,990/1,990 tests across185 files, zero skips**. Four TypeScript
configurations, declarations, ESLint and package boundaries passed. Three scoped
contracts resolve to passing assertions. Modal passed **269/269 tests across55
portable files**,16 shards, actual peak15 concurrent inputs; runner safety passed
14/14. Reports and source/reference hashes are retained in
`.build/media-workflow/receipt.json`. Modal covers the portable planner/builder,
not the actual Workers integration. Automatic media-graph partitioning, stream
merge and serialized component checkpoints remain open. No deployment or broad
Native/capability certification was performed.

### Workflow-wide explicit cancellation (2026-11-24)

`cancelMediaWorkflow(originalSpec, {workflow, JOBS})` now persists a per-node
ownership fence before terminating the platform instance. Fences cover future
nodes before parent artifact pins exist, survive full runtime restart and cancel
late matching submissions without claiming them. Existing successful results are
preserved. Optional workflow ownership participates in immutable job identity;
legacy standalone specifications remain unchanged. Older unowned workflow jobs
require their original cancellation path and cannot silently acquire ownership.

All node fences must confirm before platform termination. Any conflict/provider
failure reports bounded partial details, retains confirmed fences and leaves
termination unattempted. Retry is idempotent. Lost or redundant termination
responses reconcile authoritative terminal status. Direct platform termination
still does not imply child cancellation. Application callers must retain the
original trusted submitted spec; this capability API is not authorization.

Actual Workflows/Queue/SQLite/R2 acceptance stops a manually claimed running root
and a queued peer, fences an unsubmitted dependent, repeats cancellation, restarts
the entire runtime and blocks a prepared late child submission. It also preserves
a foreign ownership graph and reports incomplete cancellation. A prepared late
parent artifact simulates an in-flight delivery; it is not a claim that the
cancelled parent successfully committed. Existing cancellation-during-backend
coverage remains in the durable-job suite. Automatic in-flight Workflow restart
resumption and simultaneous local CPU execution remain unverified.

Regression passed **2,010/2,010 tests across187 files, zero skips**; four TypeScript
configurations, declarations, ESLint and package boundaries passed. Three new
scoped contracts resolve to passing assertions. Modal passed **289/289 tests
across57 portable files**,16 shards, actual peak7 concurrent inputs. Runner safety
passed14/14. Source/reference hashes and raw reports are retained in
`.build/workflow-cancellation/receipt.json`. No deployment or new Native media
compatibility certification was performed; the full architecture remains open.

### Independent graph partition planning and Workflow adapter (2026-11-24)

Core now discovers weakly connected components automatically and creates immutable
independent WorkUnits with canonical membership identities. Each unit receives
its own Worker memory/packet-slot admission check; aggregate resource estimates
are separate. All node execution traits and required budget fields are validated.
CPU uncertainty propagates explicitly and unsafe aggregate sums are rejected.
Connected stateful/temporal paths and shared-source branches remain indivisible,
even if checkpoint metadata is declared. No compatibility status is promoted.

The Cloudflare adapter maps discovered components into persistent command jobs
using application-supplied whole-command lowering. It rejects cross-component
artifact dependencies and more than16 jobs, pins shared objects once, and hashes
canonical source graph provenance into Workflow identity. Metadata, commands,
budgets and scheduling are captured before asynchronous hashing/input pinning.
Actual local Workflows/Queue/SQLite/R2 acceptance runs two automatically discovered
components and compares their WAV bytes with independent execution. Generic
operator-to-command compilation, connected-stream partitioning, state checkpoint
serialization and media joins remain open. See
[independent graph planning](independent-graph-planning.md).

Regression passed **2,056/2,056 tests across189 files, zero skips**. All four
TypeScript configurations, declarations, ESLint and package boundaries passed.
Three new scoped contracts resolve to passed assertions. Modal passed
**343/343 tests across60 portable files**,16 shards, actual peak16 concurrent
inputs; runner safety passed14/14. Initial focused Worker failures were caused
by a missing fixture import and are retained alongside the corrected clean run.
Source/reference hashes and raw evidence are retained in
`.build/independent-graph/receipt.json`. No deployment, simultaneous CPU execution
certification or new Native media conformance promotion was performed.

### Typed linear graph-to-command lowering (2026-11-24)

`lowerIndependentCommand` converts typed source/input-options/filter/output-options/
sink bindings into complete CLI commands. It follows the actual linear graph,
retains filter order and file option scope, and rejects missing/extra bindings,
branches, joins, ambiguous stage order, URL injection, global escapes and raw
filter/map overrides. Supported audio/video frame ports must match their filter
bindings. Option fragments and final command size are bounded; output declarations
and arguments are frozen. Registry metadata is not a generic executable codec
registry, and binding text is not inferred from feature names.

`buildCommandGraphMediaWorkflowSpec` now connects independent graph discovery,
this lowerer and persistent Workflow jobs without an application command callback.
Bindings are captured before asynchronous hashing/pinning, and lowered commands
and source provenance participate in immutable Workflow identity. Actual local
Workflows/Queue/SQLite/R2 acceptance runs two six-stage graphs and verifies exact
arguments and committed WAV bytes against the existing explicit command path.
Two additional pinned Native FFmpeg comparisons verify raw PCM byte identity for
one and two ordered volume filters over odd and extreme signed samples. This is
scoped lowering evidence, not broad capability promotion. See
[typed lowering](command-graph-lowering.md).

Regression passed **2,125/2,125 tests across192 files, zero skips**, including all
unit tests, both new Native cases and persistent Worker suites. Four TypeScript
configurations, declarations, ESLint and package boundaries passed. Four scoped
contracts resolve to passing assertions. Modal passed **410/410 tests across62
portable files**,16 shards, actual peak15 concurrent inputs; runner safety
passed14/14. Source/reference hashes and raw reports are retained in
`.build/command-graph/receipt.json`. Connected-stream partitioning, multiple-input
filter graphs, codec/filter/Wasm state serialization and general graph lowering
remain open. No deployment or whole-project conformance promotion was performed.

### Typed complex video graph lowering (2026-11-24)

`lowerComplexVideoCommand` now lowers explicit video filter DAGs, including
split/branches/joins and multiple file outputs, into stable generated link labels
and per-output maps. Declared filter pad order is preserved independently of graph
node/edge declaration order. Source/demux/decode prefixes and encode/mux/sink
suffixes stay unary and exclusively owned. All nodes and pads must be accounted
for; mixed/audio filters, shared nonfilter stages, implicit fanout, file collisions
and option scope overrides are rejected. Filter graph size and argument tokens
are bounded. Existing linear lowering reuses internal scope helpers unchanged.

`buildComplexVideoGraphMediaWorkflowSpec` connects these graphs to persistent
jobs without an application argv callback. Each connected filter graph remains
one job. Two scoped Native cases compare exact raw gray output for three finite
frames: split → hflip/null → ordered hstack, and split → two encoder/mux/sink
outputs. An independent pixel-order assertion checks stack pad semantics.
Actual local Workflows/Queue/SQLite/R2 runs both graphs and checks Native bytes,
manifest declarations and artifact ETag/version generations. Source helper code
is portable and Worker bundles contain no Node built-ins. See
[complex video lowering](complex-command-graph-lowering.md).

Regression passed **2,165/2,165 tests across196 files, zero skips**, including all
unit tests, prior and new Native lowering cases, and persistent Worker suites.
All four TypeScript configurations, declarations, ESLint and package boundaries
passed. An initial test TypeScript check caught a missing fixture import; the
corrected clean check is retained. Four scoped contracts resolve to passing
assertions. Modal final validation passed **447/447 tests across64 portable
files**,16 shards, actual peak16 concurrent inputs; the earlier445-test snapshot
is retained before two additional topology assertions were added. Runner safety
passed14/14. Source/reference hashes and raw reports are retained in
`.build/complex-command-graph/receipt.json`.

This does not split a connected graph across Workers or implement serialized
codec/filter/Wasm continuation. Audio complex graph execution and generic graph
lowering remain open. Structural multi-source lowering has unit coverage; new
Native and Workflow oracle cases cover one source only. No deployment,
simultaneous CPU execution certification or whole-project conformance promotion
was performed.

### Serializable audio FIFO state and execution checkpoint envelope (2026-11-24)

`reframeAudio` now uses an explicit stateful packed/planar FIFO with push,
finish, snapshot and disposal APIs. Its pending plane bytes, configured format,
received/emitted counters, bigint timestamp origin and terminal state have a
versioned bounded binary codec. Restore validates format, configuration, payload
length and counter relationships before allocating FIFO storage. Snapshots do
not alias mutable state. Processing must finish one input-frame transition before
snapshotting; early iterator abandonment poisons it. Completed old iterators are
inert and cannot clear a newer input transition's busy state. Native generator
disposal compatibility is retained without importing Node-specific APIs.

Core's execution checkpoint envelope binds version, job/WorkUnit, graph hash,
pinned input fingerprint, implementation version, state references and bigint
committed position. Identity mismatch is rejected before component restoration.
It is metadata validation, not authentication, object fetching or an atomic
output/state transaction. See [audio FIFO checkpoints](reframe-checkpoints.md).

New unit coverage spans all ten packed/planar widths with padded/unpadded output,
partial and aligned-empty FIFO boundaries, positive/negative bigint or unknown
PTS, finished snapshots, corruption, allocation limits and iterator ownership.
Actual local workerd acceptance commits the first three samples from four
received stereo s16p samples, persists the remaining sample and envelope to R2,
disposes the whole runtime and restores into a fresh Worker. For both pad modes,
assembled PCM bytes and PTS match uninterrupted execution and pinned Native
FFmpeg. State digest, envelope identity and committed prefix-size checks occur
before restoration. Tampered state, cancellation and insufficient budgets do not
publish resumed output.

Regression passed **2,261/2,261 tests across199 files, zero skips**. A separate
unchanged-media regression passed **34/34 tests across4 files** covering Native
asetnsamples/planar reframing and timed FLAC Node/Worker paths. Four TypeScript
configurations, declarations, ESLint and package boundaries passed after correcting
Workers TextDecoder option typing and preserving native generator disposal types.
Three scoped contracts resolve to passed assertions. Modal passed **542/542 tests
across66 portable files**,16 shards, actual peak11 concurrent inputs; runner safety
passed14/14. Source/reference hashes and raw reports are retained in
`.build/reframe-checkpoint/receipt.json`.

This is the first verified serializable filter component, not serialized generic
FFmpeg/Wasm execution. Job/Workflow runners still replay complete commands;
checkpoint coordination with media output commits, codecs/muxers, resampler
history and remaining filter/queue states is open. No production deployment,
whole-project conformance promotion or complete pipeline continuation is claimed.

### Lease-fenced checkpoint/output publication journal (2026-11-24)

A separate SQLite `MediaCheckpointCoordinator` now publishes a verified component
state pointer, output chunk pointer and input/output progress in one transaction.
Identity binds job/WorkUnit, graph hash, pinned inputs and implementation version;
every descriptor repeats that full identity to reject mismatched preparation.
Lease generations/tokens fence new commits, while an exact original-committer
retry returns current state even after expiry, a newer owner or later revision.
It does not rewind output or duplicate a published chunk. Cancellation and finish
fence future work. Revisions, object ownership prefixes, monotonic input position,
output byte deltas and metadata bounds are validated atomically.

R2 helpers stage immutable attempt-local state/output objects with conditional
puts, reconcile lost acknowledgements by exact size/digest, and reload committed
objects by ETag/version/size/SHA-256. Preparation does not publish progress.
State-only buffering and terminal flush transitions are supported. Application
code must use the committed journal as its output list and verify component
counters against journal positions. See
[coordinated checkpoint journal](media-checkpoint-journal.md).

Actual local workerd/SQLite/R2 acceptance observes revision0 after preparation,
commits with an injected lost HTTP acknowledgement and confirms one history entry
after retry. A completely fresh runtime recovers the lease and resumes from the
committed FIFO/input position. For stereo s16p8kHz n3 p0/p1, assembled PCM and actual
emitted PTS match pinned Native FFmpeg. Tests cover stale owners, old revision
replay after final publication, and independent state/output tampering. The
fixture also checks FIFO received/emitted counters against journal positions.
This certifies atomic SQLite pointer publication, not a cross-service R2 commit.

Regression passed **2,306/2,306 tests across202 files, zero skips**. Four TypeScript
configurations, declarations, ESLint and package boundaries passed. Four new
scoped contracts resolve to passed assertions. Modal passed **586/586 tests
across68 portable files**,16 shards, actual peak13 concurrent inputs; runner safety
passed14/14. Generated Workers bindings include the new SQLite coordinator.
Source/reference hashes and raw reports are retained in
`.build/media-checkpoint/receipt.json`.

This API is driven by the application; automatic queue/Workflow scheduling inside
a complete pipeline, final container assembly, codec/Wasm/muxer continuation and
orphan collection remain open. Prepared objects from stale/uncertain attempts are
retained. No production deployment, total CPU/heap certification or whole-project
conformance promotion was performed.

### Checkpoint final assembly, apad state and automatic unit runner (2026-11-24)

`finalizeMediaCheckpointOutput` now assembles a finished journal into one
destination opened through an atomic `VirtualFileSystem` writer such as staged R2
output. Before opening anything it snapshots the status and requires a finished
phase without a lease, contiguous revisions with the journal identity, exactly
one terminal commit, monotonic positions, per-revision output sizes equal to the
output deltas and object keys beneath this journal's attempt prefixes. Only
committed output objects are read, one at a time through the same ETag, version,
size and SHA-256 pins as `loadMediaCheckpointOutput`, and written in bounded
slices. Any failure before commit aborts the writer once, so the destination is
never published. This is byte concatenation; see
[final byte assembly](media-checkpoint-journal.md#final-byte-assembly).

`createAudioPadState` exposes the finite apad state machine that `padAudio` and
the CLI `apad` step now run through, with bounded tail steps (`finish(maxPackets)`)
and a strict versioned snapshot of configuration, stream format, origin,
received/emitted counters and end-of-input status. apad retains no input payload,
so there is no sample buffer to save. Restore checks configuration, the empty-input
descriptor, packet alignment, the remaining packet budget and terminal status
before any output. See [apad checkpoints](pad-checkpoints.md).

`runCheckpointedMediaUnit` drives one component WorkUnit through the journal:
claim, restore the latest committed state through its pins, process bounded
units, prepare, commit and finalize, returning `yielded` at a unit budget. A lost
commit reply is replayed with the identical descriptor and original lease, and
later failures are confirmed through `status()`. Cancellation, lease loss and
abort end the invocation without committing stale work, and in-memory state never
carries progress between invocations. See [automatic runner](media-checkpoint-runner.md).

Local workerd acceptance resumes apad from R2 in a fresh runtime for five option
sets over 8 stereo s16p samples at 8 kHz; raw PCM and packet sizes/PTS match
uninterrupted execution and the pinned Native
`aformat=s16p,asetnsamples=n=3:p=0,apad=...,asetpts=PTS+123` output and framecrc.
The runner acceptance drives the audio FIFO across destroyed runtimes, a dropped
commit reply and a crash after commit with the real SQLite coordinator and R2; the
published object matches pinned Native FFmpeg byte for byte (92 bytes unpadded,
96 bytes padded) and the committed frame sizes and PTS equal Native framecrc. The
journal acceptance additionally publishes both padding variants and verifies a
replay and a tampered chunk. These items were reviewed when implemented but not
recorded here until the full validation below.

### Checkpointed resampler state and strict component codecs (2026-11-24)

`createAudioResampleState` exposes the default Kaiser FIR as an explicit state
object; `resampleAudio` now drives it, so continuous and restored execution share
one implementation. A snapshot carries the output rate, requested precision, the
plan (rates, channels, FIR precision, taps, phases, interpolation), frame format,
PTS origin, received/emitted counters, end-of-input and terminal flags, at most
`taps + 1` history samples and any pending partial frame. Coefficients are
rebuilt from the plan on restore, and phase, position and interpolation fraction
are recomputed exactly from the `emitted` counter. A drift guard pins
`resampleAudio` output to SHA-256 digests recorded from the replaced
implementation for 11 rate pairs. See [resampler checkpoints](resample-checkpoints.md).

The resampler, apad and audio FIFO decoders now accept only the exact canonical
version 1 bytes their serializers produce. Unknown or missing fields at any
level, whitespace, reordering, escapes, number re-spellings, duplicate keys, a
BOM, truncation and trailing bytes are rejected; other versions are rejected,
never migrated. Snapshot counters above `2^63 - 1` and origins outside signed64
now fail at serialize, decode and restore, while live processing still accepts any
bigint origin. apad also range-checks its empty-input descriptor at configuration.
Allocation limits are checked before payload copies or coefficient rebuilds.
Decoders validate structure, not authenticity, so stored state needs a digest or
version pin.

Differential tests against the pinned build hand state off at every input and EOF
tail boundary and once fully chained. The forced signed16 FIR
(`aresample=<rate>:tsf=s16p`) is byte-exact for 24 fixtures (six rate pairs
including both interpolating ratios, mono/stereo, packed/planar). The default
`aresample=<rate>` is byte-exact only for 18 recorded fixtures (8 float, 10 s16
through the float FIR), not as a general float claim. Double and interpolating
float are byte-identical to uninterrupted runs but agree with Native only within
the recorded 2e-12 and 1e-6 tolerances. Local workerd restores forced-s16 states
saved mid-stream, after the last input and after one tail step for four rate
pairs in a fresh runtime, matching Native PCM byte for byte.

### Checkpointed WAV mux and verified no-clobber final assembly (2026-11-24)

`createWavMuxState` writes the Native-profile WAV header with the placeholder
sizes Native writes before its trailer, passes packet bytes through, and on finish
returns the odd-data pad byte plus at most three 4-byte patches (RIFF size, `fact`
count for non-PCM tags, data size). Its strict canonical snapshot is at most 1 KiB.
The EdgeFFmpeg default profile, other codecs and RF64-sized streams fail
explicitly; the finite `muxWav` now shares its layout, header and timing code.
See [WAV mux checkpoints](wav-mux-checkpoints.md).

Finalization gained an optional `patches` callback that receives only the
pinned terminal committed state; patches are validated (count, bytes, range,
overlap) before any destination is probed and applied while chunks stream.
Without `overwrite`, an existing destination is verified by size and streamed
SHA-256: identical content returns `existing: true` and different content throws
`MediaCheckpointOutputConflictError`, neither opening a writer. A destination that
appears before commit, or a lost conditional put, aborts staging once and is then
verified. Only `R2CommitUncertainError` and errors marked `published: true` (such
as a cleanup failure after publication) keep staging; every other commit failure
discards staging before reprobing.
`maxReadBytes` is an upper bound that halves after an adapter `RangeError`.

In this item, Native parity of the continuation is local workerd evidence for three
8 kHz cases only (stereo s16 `p=1` with LIST/INFO, mono u8 `p=0` `-bitexact` with a
pad byte, stereo f32 `p=1` with `fact`), each 23 samples in three invocations across
destroyed runtimes; the pipeline item below adds its `pcm_s16le`/`pcm_f32le`/`pcm_f64le`
outputs. The same test covers conflicts, appear races with the multipart upload
aborted, lost-put races with the completed staging object deleted, a staging
integrity failure, an uncertain publish kept for recovery, patch rejection,
overwrite and tampered terminal state. The 768-combination unit test (one test
looping over the combinations) shows equivalence to the finite `muxWav`, not to
Native.

### Automatic checkpoint Workflow scheduling (2026-11-24)

`MediaCheckpointWorkflow` runs a checkpointed unit to completion as durable
Workflow steps with no application loop. A JSON spec pins inputs and separates
graph, input and full spec hashes. A validation step (no retries) checks hashes,
the registry entry's implementation version and the runner preflight; each
`unit-<n>` step is one bounded runner invocation. `yielded` continues under the
same lease, `busy` persists its wake time and sleep duration and sleeps, other
errors use bounded step retries, and `cancelled`, `lease-lost`, `output-conflict`
and deterministic `TypeError`/`RangeError` failures end the instance. After
`finished` an immutable manifest with the destination size and SHA-256 is written
conditionally. `cancelMediaCheckpointWorkflow` fences the journal before
terminating and never terminates a finished journal. See
[checkpoint Workflow](media-checkpoint-workflow.md).

The runner now preflights every finalize option before its first journal call,
always finalizes through `finalizeMediaCheckpointOutput` (reporting `finished`
only for a published or verified destination and `output-conflict` for a differing
one; other finalization failures are rethrown), finalizes when a refused heartbeat finds another owner finished, and reports
component contract violations as `TypeError`. An opt-in `resumeLease` lets the
owner that yielded continue at once. The Workflow hands a lease only to an
execution nothing else can still be using, aborts each attempt at
`stepTimeoutMs - leaseMs - 1000`, and requires
`stepTimeoutMs >= (unitsPerInvocation + 2) * leaseMs + 1000`. Busy sleeps count
against `maxInvocations`. The integration item replaced `sleepUntil` with a
replay-stable `step.sleep(name, sleepMs)` after a restarted local engine rejected
a replayed past timestamp; both Workflow test files pass with that interface.

Local workerd acceptance uses the actual Workflows engine, SQLite coordinator and
R2 with the audio FIFO: across a full runtime restart (reactivated by
`pause()`/`resume()`), an in-step retry, a busy wait behind a foreign lease,
manifest replay, cancellation fencing, an output conflict and an
implementation-version rejection, output matches pinned Native FFmpeg byte for
byte (92/96 bytes) and framecrc. Lease handoff relies on the local engine's
1-based, persisted `ctx.attempt`; production Workflows were not exercised.

### Checkpoint orphan collection (2026-11-24)

`collectMediaCheckpointOrphans` deletes R2 attempt objects that one journal can
never reference. A key is deleted only when it exactly matches the attempt layout,
carries the `prepareMediaCheckpoint` digest marker, is referenced by no commit, no
lease is live, and its attempt is fenced: the journal is terminal, or it is `ready`
and the key's generation is at most the last committer's. The journal is read
before listing, after listing and before every delete batch; a live lease stops
the run and a regressed journal throws before deleting. Listing and deletion are
bounded, `next` resumes before the first key left undone, dry runs report the same
plan, and failures after deletion began throw `MediaCheckpointCollectionError`
with a partial report. The collector is explicit; nothing schedules it. One
coordinator namespace must own each bucket's `checkpoints/` prefix. See
[orphan collection](media-checkpoint-collection.md).

Local workerd acceptance drops one commit acknowledgement (that revision stays
committed) and stages orphans through the real prepare path: a lost output-put
acknowledgement, a failed output put and a stale owner whose commit is rejected. Nothing is listed under a live lease, the
`ready` journal deletes only fenced objects, and after a runtime restart bounded
runs continued by `next` remove exactly the remaining orphans while committed
objects, an unmarked attempt-shaped key and a non-attempt key remain. Committed
state and output still load, and finalize still matches pinned Native raw PCM
(32/36 bytes).

### Checkpointed WAV resampling pipeline (2026-11-24)

`createAudioCheckpointPipeline` in `@edge-ffmpeg/avformat` composes the four
checkpointable components into one runtime component: a ranged WAV read, the
resampler state, exactly one `asetnsamples` FIFO or finite `apad` stage, and the
WAV mux state. It continues
`ffmpeg -cpuflags 0 -i in.wav -af aresample=R[:tsf=<p>p],<stage> -c:a <codec> [-bitexact]`
one bounded unit at a time. One versioned canonical snapshot wraps the three
child codecs; `verify` chains every counter to the journal positions, and
`audioCheckpointPipelinePatches` derives the WAV trailer patches from the terminal
state. Unsupported codecs and stages, sizes needing RF64, unit/state bounds and
input chunks the pipeline does not model (LIST/INFO other than an `ISFT`-only
list, `bext`, ID3, `cue `, `SMV0`, `XMA2`, trailing bytes) are rejected
conservatively from the header before any sample read; every listed chunk kind
except `XMA2` has a unit test, and only the title/artist (`INAM` checked) and `bext`
rejections are backed by native output that actually carries the tag. Without a
rate change the input converts straight to the output format and `precision` is
unused, as Native's `full_convert` does.
`runtime-cloudflare` carries no media code. See
[checkpointed audio pipeline](checkpointed-audio-pipeline.md).

Differential tests restore the pipeline at every unit boundary and compare complete
WAV files with the pinned build: 720 byte-exact cases (s16 FIR on six rate-changing
pairs, the float FIR on four non-interpolating pairs as recorded fixtures, and all
nine format pairs without a rate change; 1-3 channels, both FIFO policies and four
apad modes), three cases resumed at every single unit boundary, 288 tolerance-only cases (double
FIR, interpolating float, s16 to f32 through the float FIR) and the tag rules.
Local workerd runs the pipeline through actual Workflows across a stale owner, a
dropped commit acknowledgement and a full restart, collects its orphans and still
finalizes Native-identical WAV; five fault-free cases (including an equal-rate
f32/s16/f32 case) also match, and tagged or over-budget inputs fail validation
before any object is written. Float FIR identity holds only for the recorded
fixtures.

### Full-suite validation of the checkpoint continuation waves (2026-11-24)

The previous wave (final assembly, apad state, runner) and this wave (resampler
state and strict codecs, WAV mux state and no-clobber assembly, Workflow
scheduling, orphan collection, checkpointed pipeline) were validated together
with the complete local suites rather than a selected regression. The first
invocation passed `npm run check` but `npm run test:workers` failed one existing
test: `tests/workers/mp4-copy-cli.test.ts` expects an MP4 copy refused for its
indexing budget to open no input reader (`[readerOpens, writes]` equal to `[0, 0]`)
and observed `[1, 0]`, 275/276 tests across 109 files passing. The cause was
outside the checkpoint code. The media backend's FLAC magic probe, added by the
FLAC waves after the last full Workers run, opens every undeclared input before
routing, so the MP4 copy refusal came after an open. `preflightMp4Copy` now holds
every MP4 copy check that needs no I/O; `executeMp4Copy` calls it and the
dispatcher runs it before the probe for undeclared inputs already routed to MP4
copy. The failure reproduced alone before the change and passes after it. A FLAC
input with MP4 output whose options MP4 copy rejects now fails with the MP4 copy
refusal instead of the FLAC route's; both are explicit, but no test covers that
combination. The interrupted first run is retained as superseded evidence.

The clean second invocation ran sequentially on one source snapshot:

- `npm run check`: four TypeScript configurations, declarations, ESLint and
  package boundaries passed; unit **2,587/2,587 tests across 201 files**.
- `npm run test:workers`: **276/276 tests across 109 files**.
- `npm run test:integration`: **2,080/2,080 tests across 82 files**.
- `npm run test:differential`: **516/516 tests across 198 files**.
- `npm run workers:bundle`: the dry-run bundle passed; nothing was deployed.

That is **5,459/5,459 tests across 590 files, zero failures and zero skips**. The
23 checkpoint and pipeline test files account for 543 of them (527 unit, 9 local
workerd, 7 differential). 84 new scoped contracts cover both waves. Against JSON
reports from the clean run, plus a separate unit JSON invocation that also passed
2,587/2,587, all 792 contracts (708 existing and 84 new) resolve to exactly one
passed assertion under the compatibility report's matcher. Raw logs, JSON reports
and the contract check are retained in the local, git-ignored
`.build/checkpoint-continuation/` directory, and its `receipt.json` records the
source/reference hashes and the hash of each retained file. The reframe, runner,
journal, Workflow and pipeline contributor docs were corrected for the strict
codecs, the orphan collector and the pipeline's tag rejection wording. A later
documentation-only audit corrected wording in these sections and in the resampler,
apad, WAV mux, runner, Workflow and pipeline docs; no source or test changed, so
the receipt's hashes for those docs predate the audit.

Open after this validation: float FIR identity holds only for the recorded
fixtures and double/interpolating float remain tolerance-only. The WAV mux state
is compared with Native only through the three standalone workerd cases and the
pipeline's `pcm_s16le`/`pcm_f32le`/`pcm_f64le` outputs; other codecs rely on
equivalence with the finite `muxWav`. Output PTS beyond signed64 are not
native-verified. Workflow lease handoff relies on the local engine's 1-based
persisted `ctx.attempt`, the local engine needs `pause()`/`resume()` after a
restart, and deterministic plain `Error`s raised inside a unit step (committed
digest mismatch, pipeline refusals from `process` or `restore` unless a binding
maps them) are retried before failing. After the audit, the pipeline's rejection
messages and the input-chunk unit test title were reworded so they no longer claim
that native carries every rejected chunk; `XMA2` rejection has no test. Orphan collection is not
scheduled, cannot fence a `ready` journal above its last committer and requires
one coordinator namespace per bucket. There is no lease renewal during a unit, no
release on yield, no journal beyond 256 revisions, no RF64, other containers or
codecs, multiple outputs or parallel WorkUnits. The 9,216-case resampler and
13,824-output WAV comparisons, the short-stream probe and the mutation harnesses
remain scratch evidence. No Modal run, production Cloudflare execution,
compatibility certification or capability promotion was performed.

### Pilot integration: adelay, Wave64 and negate (2026-11-24)

Three pilot branches were merged onto the validated base `47001fc`: `pilot/adelay`
(`a851050`), `pilot/w64` (`cc12ee1`) and `pilot/negate` (`54fd558`), as merge
commits `c98a95d`, `2c87423` and `4b48ec7`. The only conflict was one line in
`packages/avformat/src/index.ts`: the `planPcmMemory` call. There, adelay counts
itself among the buffer-allocating filter nodes (two payload slots, like volume
and apad), and w64 adds 168 bytes of output scratch. Both edits were kept.

`adelay` runs in the bounded linear audio chain for the WAV, AIFF, raw PCM and
framecrc CLI paths and through `delayAudio`. Delay lists follow native
`config_input`: `<n>S` samples, `<n>s` seconds, otherwise milliseconds, with
fractional `s`/`S` suffixes falling back to milliseconds, float32 arithmetic
truncated toward zero, unread tokens beyond the channel count and `all` repeating
the last value. The common minimum delay is emitted as leading silence and the
remaining maximum as a flush, both in chunks of at most 2048 samples, and these
drive packet sections, output seek/duration and `-frames:a`. Against the pinned
build, `tests/differential/adelay.test.ts` compares 1,022 framecrc or file outputs
byte for byte: 540 chain, 192 time/frame-limit, 48 empty-input, 60 WAV/AIFF/raw
file, 98 rounding/suffix, 36 small-budget and 48 channel-conversion cases. It also
checks 18 refusals before output. Unimplemented delay syntaxes and the combination
with sample-rate conversion fail explicitly. See [adelay](adelay.md).

Wave64 demux and mux cover the eight WAV PCM/G.711 codecs, with `-f w64`, the
`.w64` extension and detection from the native riff/wave GUIDs. The demuxer walks
GUID chunks to EOF in bounded reads and, as native does, counts the muxer's
alignment padding as samples. The muxer writes the sizes and fact count of
native's seekable trailer. `tests/differential/w64.test.ts` compares 192 muxed
files byte for byte (eight codecs, one to three channels, 8000/96000 Hz, four
lengths). Of the 192 native-written files, 146 open with the expected header info
(checked against computed values, not native output). Their packets, copy
framecrc, s16le decode and W64 copy are byte-identical to native. The other 46
have a partial final sample frame after padding, and EdgeFFmpeg refuses them
explicitly ("partial sample frame"). For these files, native emits a final packet
that ends in a partial frame. Only scratch probes show this; the test asserts the
refusal alone. A further
192 timing cases cover four seek/duration/frame-limit profiles, copy or a
fixed-volume/asetnsamples/asetrate chain, and framecrc, W64 and WAV output.
`tests/workers/w64.test.ts` runs 48 cases inside local workerd (mux, auto-detected
copy framecrc and W64 to WAV for eight codecs at two rates) with at most 64-byte
reads and writes over an in-memory filesystem, not R2. See
[Wave64 support](w64-support.md).

`negate` follows the standalone pinned `vf_negate.c` for its twelve declared
8-bit layouts in the linear chain, branch graph and replay executors. NV12/NV21
input receives an automatic conversion, and `components`/`negate_alpha` follow
native flag folding, the `0x77` default exception, packed rgba-map selection and
component availability errors. The native comparisons are: 1,440 helper runs
(726 byte matches, 714 matching rejections); 248 option cases with identical
acceptance (116 byte matches); 28 explicit refusals of unimplemented forms, 20 of
which native accepts; 10,080 negotiated linear cases
(8,936 byte matches, 1,144 matching rejections); 384 CLI outputs; 96 outputs from
48 `-filter_complex` commands; 7 CLI rejections before output; 16 replay outputs
and 16 Node launcher outputs. In total that is 12,267 native invocations. The timed
actor executors reject `negate`. See [negate](negate.md).

The first full run below was preceded by a scoped run of the two existing test
files that name `adelay`. Both failed on the merged tree:
`tests/integration/flac-timed-filters.test.ts` (1 of 43) and
`tests/workers/flac-timed-filters.test.ts` (1 of 1). These tests used `adelay=1`
as a filter the parser rejects (`execution-failed`) on a timed FLAC command. The
parser now accepts adelay, so the timed FLAC check refuses it before any output
opens with `unsupported-command` and the existing scheduling diagnostic, as it
does `asetrate`. Only the expected code for adelay changed. The read, open,
sentinel and staging assertions are unchanged, and `atrim` still covers the
parser rejection. Probing beyond the committed tests showed that untimed FLAC input
with adelay is accepted, not refused as `adelay.md` claimed. Scratch probes matched
pinned native for 24 outputs, but the path has no committed comparison, and
`adelay.md` now says so. FLAC rate conversion with adelay fails before output with
adelay's own rate-conversion error. The adelay refusal test's comment also
claimed that native accepts `5S:1:1`, `delays=5S:5S` and `5S:foo=1`, which the
pinned build rejects. The test now asserts the native exit status of every
refused form, and the doc's two lists were corrected.

The full validation then ran once, sequentially, on one source snapshot (stable
before and after) with Node v26.12.0 on macOS arm64:

- `npm run check`: four TypeScript configurations, declarations, ESLint and
  package boundaries passed; unit **2,602/2,602 tests across 204 files**.
- `npm run test:workers`: **277/277 tests across 110 files**.
- `npm run test:integration`: **2,081/2,081 tests across 83 files**.
- `npm run test:differential`: **536/536 tests across 205 files**.
- `npm run workers:bundle`: the dry-run bundle passed; nothing was deployed.
  Wrangler's update check still contacted the npm registry. It reported 4.165.0
  with 4.167.0 available. The log shows the dry run exiting before any upload,
  with metrics disabled through `WRANGLER_SEND_METRICS=false`.

That is **5,496/5,496 tests across 602 files, zero failures and zero skips**.
Against the base's 5,459 tests across 590 files, the 37 added tests are the
pilots' 15 unit, 1 Workers, 1 integration and 20 differential tests in 12 new
files. The earlier report of 2,593 unit tests on the merged tree does not equal
2,587 plus the 15 pilot unit tests and was not reproduced. It equals 2,587 plus
only adelay's 6 unit tests. No log was retained to show which tree produced it.
38 new scoped
contracts cover the pilots' tests and the timed FLAC adelay refusal. All 830
contracts (792 existing and 38 new) resolve to exactly one passed assertion under
the compatibility report's matcher. They were checked against the clean run's own
JSON reports, including the unit report written by the same `npm run check`
invocation. Raw logs, JSON reports, the scoped prechecks, the scratch probes and
the contract check are retained in the local, git-ignored
`.build/pilot-integration/` directory. Its `receipt.json` records the
source/reference hashes and the hash of each retained file.
`compat/implementation-progress.json` gains `partial` entries for `filter.adelay`
and `filter.negate` with runtime `node`, because neither has workerd output
evidence, and for `demuxer.w64` and `muxer.w64` with runtime `cloudflare`, because
of the local workerd cases. `compat/capabilities.json` was regenerated with
`npm run reference:extract`; only those four entries changed. Nothing was promoted
to `conformant` or `bitexact`.

Open after this validation:

- The pilots were launched with cloud ("remote") isolation but actually ran
  locally in git worktrees on macOS arm64. No Linux or cloud evidence exists for
  any of the three capabilities, and every native comparison above is against
  the macOS arm64 reference only.
- GitHub Actions CI did not start on this repository because of an account
  billing/spending-limit block, so no CI run covers the merge.
- A fresh checkout fails `npm run check` without the git-ignored
  `.build/codecs/flac/edge-flac.wasm` (read by five unit files),
  `.build/flac-investigation/native-cases.json` (two unit files) and the
  `upstream/ffmpeg` submodule (`tests/unit/fate.test.js`).
- Parallel pilot agents that shared one scratch directory overwrote each other's
  files. This validation ran alone.
- `npm run test:workers -- <file>` still runs the whole Workers suite, because the
  script's own `tests/workers` filter matches every file. Scoped reruns need
  `npx vitest run <file> --maxWorkers=1`.
- The video executors pass a parsed step they have no branch for through
  unchanged instead of refusing it. The negate pilot had to add explicit
  branches to the linear, branch-graph and replay executors.
- Untimed FLAC input with adelay, s24/companded adelay sources, AU output, MP4/H264
  negate, R2-backed and pipe/non-seekable W64 I/O, checkpointed W64 and production
  Workers have no committed comparison.
- On that untimed FLAC path, the `processFlacAudioFilters` resident reservation
  counts nothing for adelay's rings or output frames. Only `delayAudio`'s
  `maxFrameBytes` checks bound them, at the buffer limit. The PCM CLI path counts
  them through `planPcmMemory`.
- `reference:extract` does not copy the progress `runtime` field, so
  `compat/capabilities.json` still lists `cloudflare` for adelay and negate, as it
  does for every capability.
- No Modal run, production Cloudflare execution, compatibility certification or
  capability promotion was performed.

A later audit compared these records with the code, the tests and the retained
logs. The per-test comparison counts were re-derived from the test sources. The
suite totals came from the clean run's JSON reports, and the contract totals from
the retained `contract-check.json`. All matched. Each pilot's differential tests
compare against output from the pinned `.build/reference/ffmpeg`. Wording was
corrected where it went beyond the tests:

- `adelay.md`: the exact value for 110.839 ms at 11025 Hz is 1221.999975, not
  1221.4. Native also rejects `inf`, which the doc had listed as native-valid.
  Whitespace, timeline `enable` and runtime-command refusals were described too
  broadly. The buffer accounting reports the longest ring, not each ring. The doc
  did not say that the float32-midpoint refusal has no test, and did not mention
  the FLAC reservation gap above.
- `w64-support.md` and this section: the 146 files' info is checked against
  computed header values, not against native. Native's behaviour on partial-frame
  files comes from scratch probes only.
- `negate.md`: runtime commands and 9-16 bit input fail outside negate and have
  no committed test. The checks run before any output is opened; the tests do not
  show they run before all file I/O.

The audit's scratch probes ran the pinned macOS arm64 native and the EdgeFFmpeg
Node CLI. They are not committed tests and are not retained in
`.build/pilot-integration/`. The doc edits came after `receipt.json` was written, so
its doc hashes and `changedAfterValidation` do not cover them. No test, contract
or progress entry was changed by the audit.

### Wave 1 cloud integration: 40 routines, 30 capabilities kept (2026-11-24)

Wave 1 ran 40 cloud routines, one per capability. Each routine worked in its own
Linux x86_64 sandbox, built the pinned native FFmpeg 9.0.2 reference there
(sha256 `ac302e4d…893c`) and delivered one single-commit branch
`origin/wave1/<slug>`. The specifications are in
[wave1/specs](wave1/specs/), the selection data in `wave1/selection.json`, and
each branch's machine-readable report in `wave1/<slug>.json`. The routines built
on the registries from `prep/registries` (`fa4e96b`). An audio filter adds one
export line to `packages/avfilter/src/audio/registry.ts`, a video operator adds
one import line and one array entry to `packages/avfilter/src/video-ops/registry.ts`,
and a container adds one line to `packages/containers/src/registry.ts`. All three
files merge with `merge=union`. The reports gave 37 branches as complete and 3 as
partial (`vf-swapuv`, `vf-chromashift`, `af-afade`). All 40 branches were merged onto `9987675` as
`wave1/integration`. One reconciliation commit (`4bd37b1`) removed two container
registry lines that the union merge had duplicated. It also stopped the hash
muxer unit test from asserting the full output-format listing.

Three native builds are involved, and the evidence below names the one it used.
The per-feature docs cite the sandbox build (`ac302e4d…893c`, Linux x86_64). The
local integration run used the pinned macOS arm64 reference (`1b86106f…ab92`).
GitHub Actions builds its own Linux x86_64 reference (`58295ca5…f966`). All three
come from the same pinned commit, but they are different binaries.

Four area reviews read each branch against its specification, its report and the
upstream source. Every differential test runs `.build/reference/ffmpeg` at test
time and compares exactly. None compares against a self-generated oracle or a
digest committed from one platform; sox's FATE test also checks upstream's
`tests/ref/lavf/sox` MD5. Every branch kept to the recipe: new source files of
its own (one module, or two for epx, fillborders and the hash muxers), its
registry line(s), its own NOTICE and tests in new files.

- **Audio filters (16).** channelmap and crystalizer were accepted. acopy,
  aperms, dcshift, aderivative, aintegral, earwax, adynamicsmooth, haas,
  extrastereo, stereowiden and aecho were accepted with notes. asoftclip,
  compensationdelay and afade needed fixes; all three were fixed and kept.
- **Video filters (14).** copy and il were accepted, and field and epx were
  accepted with notes. The other ten (swapuv, limiter, pixelize, shuffleplanes,
  chromashift, erosion, dilation, deflate, inflate, fillborders) need a fix that
  cannot be made inside any one branch. They were reverted and deferred.
- **Demuxers and muxers (10).** rso was accepted. wve, epaf, avr, pvf, sox,
  ircam, nistsphere and the md5/hash/crc/streamhash muxers were accepted with
  notes. sds needed a fix; it was fixed and kept.

Integration fixes, each committed separately. Every native probe quoted in these
bullets was made against the macOS arm64 reference, and the new and changed tests
have run only on macOS so far (see the Linux CI paragraph below):

- `d4a955f` asoftclip: the parser skipped every empty option token, so
  `asoftclip=hard::0.5` produced output while native fails with 234. Now only a
  single trailing `:` is skipped. The unit test and the native-status refusal
  test gained four empty-token forms (native statuses probed on macOS: 234 for
  all four, and 0 for `hard:0.5:`).
- `1c59279` compensationdelay: native's ring is a power of two sized from the
  50 °C front delay, and it reads `(w + buf_size - delay) & mask`. Colder delays
  that exceed `buf_size` therefore wrap to `delay mod buf_size`, and the branch's
  `delay + 1` ring ignored that. Native impulse probes (macOS reference) put the echo at sample 471
  for 50000 Hz with `m=100:cm=100:mm=10:temp=-50`, where the branch put it at
  16855, and at sample 235 for 25000 Hz. The fix ports `buf_size` and reduces both
  the delay and the reservation. A new unit test checks the native ring
  transcription. A new ungated differential (30 framecrc at 25000, 50000 and
  8000 Hz) was recorded as failing without the fix on macOS. Its `dry=0:wet=1`
  copies and non-overlapping impulses are designed to involve no rounded float
  arithmetic, so the test is not gated; it has passed only on macOS so far. The
  same correction was made to `compensationdelay.md` and to the wave 1 spec
  (`35-af-compensationdelay.md`), whose claim that a `delay + 1` ring gives
  identical output holds only while `delay < buf_size`.
- `ea1fe64` afade: the ungated `ipar` cases failed on macOS, because the arm64
  reference fuses `1 - (1 - g) * (1 - g)` (78 of 302 gains differ for `ns=301`).
  All 96 `ipar` comparisons and 14 `ipar` refusals moved, unchanged, into one
  linux/x64 test. The claim in `afade.md` that default gains are exact on every
  platform was corrected. This is the only gate whose macOS difference this
  record measures.
- `de80096` sds: `sds_probe` compares `AV_RB32(buf)` with `0xF07E0001`, but the
  probe ignored byte 2. `head` and `probeSds` now require `00` there. Declared
  `-f sds` still ignores byte 2, as `sds_read_header` does; 18 new native
  comparisons cover that case. Undetected byte-2 files are refused. The test
  asserts native's status for them: 183 without the `.sds` extension, and 0 with
  it, because native falls back to the extension. The existing refusal test
  gained two byte-2 cases where native exits 187. The `F0 7E xx 01` wording in the
  spec, [container-registry](container-registry.md) and
  [sds-support](sds-support.md) was corrected.
- `15bfffb` ircam, found by the full macOS run: the refusal for more than 512
  channels expected native to exit 218. That is `AVERROR(ENOSYS)` on Linux; the
  macOS reference exits 178 (ENOSYS is 78 there). EdgeFFmpeg always uses the
  Linux value. The test now requires the host's ENOSYS status from native, read
  from `os.constants.errno`, and 218 from EdgeFFmpeg. On Linux, where the host
  value is 218, the comparison is unchanged.
- `2934bb9`: `git revert` also applies `merge=union`, so the ten video reverts
  kept their registry lines. Those lines were removed by hand.

Deferred (reverted with `git revert -m 1`; the branches stay at
`origin/wave1/<slug>`): `vf-swapuv` (`3b2237b`), `vf-limiter` (`b233390`),
`vf-pixelize` (`9aaf51c`), `vf-shuffleplanes` (`5835d63`), `vf-chromashift`
(`3181758`), `vf-erosion` (`ae66345`), `vf-dilation` (`e2d91c5`), `vf-deflate`
(`8e4d828`), `vf-inflate` (`eea5ffc`) and `vf-fillborders` (`bf54aaf`). The
negotiation table in `packages/avfilter/src/video-ops/formats.ts` has no `gbrap`,
`yuva444p`, `yuva422p` or `yuvj444p`. When native's `query_formats` converts into
one of those, the planner quietly picks another table format, and the output
differs from native instead of being refused before output. Native probes of the
auto-inserted scale target show the cases. They ran on the macOS arm64
reference:

- packed RGBA becomes `gbrap` natively but `yuva420p` here, for limiter,
  pixelize, erosion, dilation, deflate, inflate and fillborders;
- gray becomes `yuvj444p` natively, for swapuv and chromashift, and packed RGBA
  becomes `yuva444p` natively for swapuv;
- shuffleplanes' own linear test has 1,568 probes: 14 sources, 14 maps
  including the default, 2 chains and 4 targets. In 766 of them native picks a
  format outside the table, and the test asserts only that EdgeFFmpeg's format
  differs. That count comes from the branch's test, which passed in the Linux
  sandbox and on Linux CI.

A kernel-level fix is not possible inside a branch, because an operator's
`validate()` sees only the negotiated format. The fix is one shared
plan-time refusal in the linear, frame-graph and timed negotiators.

The final validation ran once, sequentially, on one source snapshot
(`e5a1229a…25dc`, stable before and after; head `b967460`), with Node v26.12.0 on
macOS arm64 and the pinned reference (sha256 `1b86106f…ab92`):

- `npm run check`: four TypeScript configurations, declarations, ESLint and
  package boundaries passed; unit **2,838/2,838 tests across 240 files**.
- `npm run test:workers`: **277/277 tests across 110 files**.
- `npm run test:integration`: **2,081/2,081 tests across 83 files**.
- `npm run test:differential`: **666 tests across 238 files: 642 passed, 24 skipped, none failed**.
- `WRANGLER_SEND_METRICS=false npm run workers:bundle`: the dry-run bundle passed (wrangler 4.165.0, 1,323.97 KiB); nothing was deployed.

On macOS arm64 that is **5,862 tests across 671 files: 5,838 passed, 24 skipped and none failed**. All of the previous clean totals on
`feat/initial-implementation` still pass: unit 2,602, workers 277, integration
2,081 and differential 536. This was checked against the pilot run's JSON
reports, per file and full test name and counting repeated names: every one of
those 5,496 tests passes again. Workers and integration are unchanged, because no
wave 1 branch adds tests there. The 24 skipped tests are linux/x64-gated
differential tests from ten audio files. The specifications told routines to gate
float-sensitive cases to linux/x64. The usual reason is that the macOS arm64
reference fuses some floating-point expressions that EdgeFFmpeg evaluates unfused.
The routines had only Linux references, so the gates are precautions, not macOS
measurements. compensationdelay's test says only that unfused arithmetic was
verified on Linux x64. This record measures a macOS difference only for afade
(`ea1fe64` above). Skips per file:

- adynamicsmooth: 3
- aecho: 5
- afade: 2, `ipar` and non-default gains
- aintegral: 2
- asoftclip: 1, alg
- compensationdelay: 2
- crystalizer: 3
- extrastereo: 2
- haas: 2
- stereowiden: 2

Two branches gate silently. On any host other than linux/x64,
`dcshift.test.ts` drops its f32/f64 sources from both comparison tests, and
`aderivative.test.ts` drops its float sources (some loops drop them only for
s16 output). Neither reports a skip, so the macOS pass covers fewer cases than
the test titles say. An earlier full run on `2934bb9` was superseded. It had the same test counts
and skips, and its only failure was the ircam case above.

GitHub Actions run 45402980700 ran on Linux x86_64 (Node v24.22.3, CI-built
reference `58295ca5…f966`) at `b829893`. That commit holds the 40 branch merges,
the reconciliation commit `4bd37b1` and the CI safe-directory fix. It comes before
the integration fixes and reverts. Like the baseline, the run concluded
**failure**. Its failures match the baseline run 45321289869 exactly. The baseline
ran at `a70c237`, which is `feat/initial-implementation` (`9fd9ae3`) plus the same
CI fix, without the registries or wave 1:

| Suite | Tests | Failed | Baseline tests | Baseline failed |
|---|---|---|---|---|
| unit | 2,852 | 10 | 2,569 | 10 |
| integration | 2,000 | 81 | 2,000 | 81 |
| differential | 675 | 23 | 496 | 23 |
| workers | 264 (4 skipped) | 26 | 264 (4 skipped) | 26 |

The match holds per (file, full test name), and the same 26 files fail to load
in both runs. There are **no new Linux failures at `b829893`**. This record did
not diagnose each baseline failure. The failure lists show 10 resample-checkpoint
unit tests with macOS-pinned digests. They also show files that fail to load
because `.build/flac-investigation` is missing or because BMP and MP4 evidence is
pinned to another reference binary. The remaining failures are spread over all
four suites. They include FLAC, H264, checkpoint, channel-layout, raw-video,
permission and directory tests. Every non-test gate passed in both runs:
reference extraction, the FATE inventory, the FATE audio audit and FATE
execution, typecheck, declarations, lint, boundaries, worker types and the
worker bundle.
The four test gates failed in both. The kept wave 1 files passed there: unit
185/185 and differential 121/121, with no skips, so every linux/x64-gated case
ran and passed on Linux. They did so in their pre-fix form.
The deferred video files also passed (unit 48/48, differential 52/52). The
divergence that defers them is a missing refusal, which their tests pin rather
than catch. Linux CI has not run the final head, because nothing was pushed.

`compat/test-contracts.json` gains 185 scoped contracts. 181 come from the kept
branches' `proposedContracts`, and four cover tests added by the integration
fixes. Their modes were normalised to the existing vocabulary: platform, path and
filter-mode labels were dropped, `semantic` was added, and `bit-exact` was added
to native comparisons. Thirteen names gained their describe prefix, so that they
equal the Vitest full name. The 24 contracts for linux/x64-gated tests say in
their scope that they resolve only on a linux/x64 run. Under the compatibility
report's matcher, applied to the macOS final run's JSON, all 830 existing
contracts and 161 of the 185 new ones resolve to exactly one passed test. The
other 24 are the Linux-only contracts. 23 of them match one skipped test.
asoftclip's alg contract has no match on macOS, because its title is computed per
platform. The matcher's full status also requires the whole suite to pass, and
`summarizeSuite` counts a file with any skipped test as failed. On macOS the ten
gated files therefore fail, and so does the differential suite. None of the 494
contracts on differential files passes: 493 read failed and asoftclip's alg
contract reads unverified. Only 521 of the 1,015 contracts pass under the full
status. In the CI run's
JSON, 23 of the 24 Linux-only contracts resolve to a passed test. The 24th,
`filter.afade.ipar`, names a test added after `b829893`; its cases passed there
inside the then-ungated tests. `compat/implementation-progress.json` gains 36
`partial` entries with runtime `node`, because no branch has workerd evidence:
16 audio filters, 4 video filters, and the demuxers and muxers of wve, epaf, avr,
pvf, rso, sox, ircam, nistsphere, md5, hash, crc, streamhash and sds.
`compat/capabilities.json` was regenerated with `npm run reference:extract`.
Besides those 36 entries, it picked up `filter.adelay`'s
`tests/workers/flac-timed-filters.test.ts` reference. Progress already listed
that file, but the committed manifest lacked it. Nothing was promoted to
`conformant` or `bitexact`. Raw logs, JSON reports, the superseded run's logs, the
CI failure lists and the contract check were written to the git-ignored
`.build/wave1-integration/` of a temporary integration worktree, with hashes in its
`receipt.json`. That worktree was later deleted by an operating-system temporary
directory cleanup, so those local files and the receipt no longer exist; the counts
above were checked against them by the audit before deletion. The Linux CI
artifacts of runs 45321289869 and 45402980700 remain on GitHub for their retention
period.

Open after this integration:

- **compat:report on macOS.** The gated skips fail the differential suite under
  `summarizeSuite`. While those gates exist, `developmentValidation` cannot pass
  on macOS. A platform-scoped contract or skip policy is a tooling decision.
- **Deferred video branches.** The ten branches need the shared negotiation fix
  above. After it, the tests that now pin the divergence (swapuv's gray and
  packed-alpha test, chromashift's gray test, shuffleplanes' "outside" branch)
  should become refusal assertions.
- **No Linux CI on the final head.** The fixes and the new tests have macOS
  evidence only. The compensationdelay-wrap and sds byte-2 differentials are
  ungated and are designed to be float-insensitive, but neither has run on Linux.
  The afade `ipar` test is linux-only, so it has not run at all; its cases ran on
  Linux only inside the pre-fix tests.
- **Silent and inconsistent gating.** dcshift and aderivative weaken silently on
  macOS. Some branches gate on `process.platform`, others on the reference's
  build metadata. asoftclip's alg test title changes per platform, so its
  contract stays unverified on macOS.
- **Reservations.** aderivative's `reserve()` under-declares its Float64 state.
  earwax keeps undeclared `Int16Array` copies of each frame's two planes
  resident across the yield. [earwax](earwax.md) now says so.
- **aintegral's refusal test** accepts an existing empty output file.
- **Non-finite float input.** It is handled inconsistently, either refused
  mid-stream or processed with untested NaN parity, and has no CLI coverage.
- **Shared container gaps.** The AIFF muxer writes no CHAN chunk for guessed
  layouts of three or more channels, without refusing. More inputs now reach it.
  Undetected input exits 1 where native exits 183 (187 for some byte-2 SDS
  files). Native's extension-fallback detection is not modelled.
- **avr** refuses non-`2BIT` files under `-f avr`, which native accepts
  (`avr_read_header` skips the magic). No test covers this case.
  [avr-support](avr-support.md) now lists it.
- **Review notes not fixed here.** field does not clear `AV_FRAME_FLAG_INTERLACED`.
  The flag cannot be seen in rawvideo or framecrc output. epx's timed path is
  compared only with packed RGBA sources. haas does not reproduce native's int
  overflow above about 53.7 MHz.
- **sox and ircam FATE tests** need a host C compiler.
- **Filter combinations.** No chain combines two wave 1 filters.
- **Registry recipe.** `merge=union` also governs `git revert`, so a reverted
  registry merge keeps its lines.
- **Fresh checkout.** `npm run check` still needs the git-ignored `.build`
  artifacts and the `upstream/ffmpeg` submodule. This worktree reached them
  through symlinks.
- No Modal run, production Cloudflare execution, compatibility certification or
  capability promotion was performed.

An audit of this section checked each count against the raw run logs, the Vitest
JSON reports of the macOS run and of both CI runs, the receipt and the branch
reports. It corrected these claims:

- ten gated files, not eleven;
- 493 failed contracts and one unverified, not 494 failed;
- the baseline run's head and its failure description;
- the CI conclusion and the CI-built reference;
- the shuffleplanes probe scope;
- the gate rationale;
- which evidence is macOS-only.

It also spot-checked six branches' feature docs against their tests: dcshift,
earwax, il, epx, avr and the hash muxers. The comparison counts in all six docs
match the tests' asserted totals. These docs were corrected:

- [dcshift](dcshift.md): its counts hold only on linux/x64;
- [earwax](earwax.md): its reservation leaves out the resident plane copies;
- [avr-support](avr-support.md): the unlisted signature refusal, and stale
  wording that said the tests never ran on macOS;
- [hash-muxers](hash-muxers.md): an output listing that is stale after
  integration.

The audit edits came after `receipt.json` was written, so its doc hashes and
`changedAfterValidation` do not cover them. No test, contract or progress entry
was changed by the audit.

### Video follow-up: shared negotiation, platform-aware report and the ten deferred video operators (2026-11-25)

Branch `wave1/video-followup` starts at `1cf5b96`, the pushed head of
`feat/initial-implementation` and `wave1/integration`. It was built in the
worktree `.claude/worktrees/wave1-int`. Nothing was pushed. Its 21 commits before
this record, in order:

- `b3c5c90`, `5fe0db6`, `1a7e9e8`: the compatibility report handles
  platform-gated tests (below).
- `e08639e`, `7d965fd`, `1bf81e9`: the shared video negotiation fix and its test.
- `fe89971` to `b288a9d` (13 commits): the ten deferred video operators re-landed.
- `9d0c088`: asoftclip's alg test title no longer depends on the platform.
- `7c5e0e1`: contracts and progress entries.

**Shared negotiation fix.** `packages/avfilter/src/video-ops/formats.ts` now
lists every non-hwaccel pixel format of the pinned build: 251, in AVPixelFormat
order. Each entry has its component count, chroma shifts, flags, component
depths, padded bits per pixel and whether vf_scale accepts it as input or
output. A C helper generated the table from the pinned libavutil and
libswscale. The scoring reimplements `get_pix_fmt_score`, `get_color_type` and
`av_find_best_pix_fmt_of_2`. The 14 formats with frame storage remain the
executable table (`negotiationOrder`).

The linear, frame-graph and timed negotiators now negotiate over the full table
and use vf_scale's lists for scale pads. When a negotiated link has no frame
storage here, they refuse it at plan time, before geometry and before any
output is opened, with
`Video filter X input negotiates F, which is not implemented` or
`Video output negotiates F, which is not implemented`. They never substitute
another format.

Legacy `yuvj420p`, `yuvj422p` and `yuvj444p` sources on linear chains, such as
full-range H.264, now negotiate under their own names, as native does. A yuvj
link stores planar YUV and runs only when its producer reads a yuvj link.
negate and transpose still declare lists trimmed to the executable table. A new
descriptor flag, `jpegSiblings`, adds back the yuvj siblings that native lists.

The native evidence was taken on macOS arm64 with the pinned reference (sha256
`1b86106f…ab92`):

- **Picks.** The chooser agrees with the pinned libavutil
  `av_find_best_pix_fmt_of_2` on all 7,875,125 picks: every one of the 251
  sources against each of the 31,375 pairs `d1 < d2` in AVPixelFormat order,
  with `has_alpha` taken from the source as `pick_format` does. The check ran on
  a candidate copy of `formats.ts` whose table and chooser are those committed;
  the committed file adds only the yuvj handling of `7d965fd` and a comment.
  It links a C helper against the pinned libavutil, so it is evidence only, not
  a CI test.
- **Negotiation probes.** `tests/differential/video-negotiation.test.ts` reads
  native's negotiated format from showinfo for 2,601 cases: 17 accepted inputs,
  51 filters and 3 targets. The 51 filters are null, negate, `transpose=1` and
  epx, eight native operator lists, 15 representative `format=` lists and 24
  seeded `format=` lists. Every case picks native's format. This test compares
  picks only: 830 picks have storage here and 1,771 are refused, naming exactly
  native's format.
- **Refusal paths.** A second test refuses five reachable picks without storage
  by name on the linear, graph, stream, actor and timed paths and through four
  CLI configurations (the media backend with `-vf` and with `-filter_complex`,
  the timed backend with its producer and pull schedulers), with no output
  opened (45 refusals). It also runs three executable picks byte-exact on all
  five paths (15 runs).
- **yuvj sources.** A third test runs seven yuvj chains byte-exact. Five of them
  picked another format before the fix, when they were negotiated from the
  storage name.

These behaviour changes are intentional:

- `format=` lists naming layout-only formats (`rgb0`, `rgb555le`, `pal8`,
  `monob` and so on) used to fail with `Invalid video format candidates`. They
  now negotiate. They run when native's pick has storage and are refused by name
  otherwise.
- Graph-path sources that have a frame layout here but are outside the 14
  formats, such as `rgb0` or `pal8`, fail with the named refusal instead of
  `Unsupported branch converter`. Sources without a frame layout here, such as
  `yuv410p`, `gbrap` or `yuvj420p` on the graph path, still fail earlier with
  `Unsupported video pixel format`.
- yuvj sources follow native's picks. For example, `yuvj420p` with
  `format=rgb24|yuv444p` now outputs rgb24, as native does; it was yuv444p.

**Reintegrated video operators.** All ten deferred operators are back: swapuv,
limiter, pixelize, shuffleplanes, chromashift, erosion, dilation, deflate,
inflate and fillborders. None remains deferred, and none had to be reverted
again. Each re-land commit restores every file its revert commit removed. In
the same commit, the operator's module, its two test files and its doc are
changed for the shared negotiation, as described below. So no re-land is a plain
inverse of its revert. The other restored files are byte-identical to the
pre-revert files. Among them are the NOTICE file and the
`docs/contributing/wave1/` specification. The reverts did not touch the
registry lines, which `2934bb9` had removed by hand, so each operator's import
line and array entry were added by hand again.
`packages/avfilter/src/video-ops/registry.ts` now has 29 operator imports and
29 entries, each once. Compared with `origin/wave1/<slug>`, each operator
differs only in its module, its two test files and its doc.

`formats()` now returns native's full `query_formats` list in declared order,
not its intersection with the 14-format table:

- swapuv: 70 formats (`is_planar_yuv`);
- limiter, erosion, dilation, deflate, inflate and fillborders: 57;
- pixelize: 58;
- chromashift: 39 (`yuv_pix_fmts`);
- shuffleplanes: native's rule over every non-palette format. Its plane counts
  and subsampling were transcribed from the pinned libavutil, and all 256 maps
  (9,619 entries) match a C helper linked against `libavutil.a`. That check is
  evidence only.

Frames still run only in formats with storage here, plus yuvj sources on linear
chains. The shared negotiators refuse every other pick by name. As a result:

- packed RGB with alpha (rgba, bgra, argb, abgr) is refused as `gbrap` for
  limiter, pixelize, the four neighbour filters and fillborders;
- gray is refused as `yuvj444p` for swapuv and chromashift;
- packed RGB with alpha is refused as `yuva444p` for swapuv and chromashift;
- shuffleplanes' picks without storage are refused by name. Its 163 maps that
  admit no format with storage, such as `3:3:3:3`, now parse, as they do
  natively. They are refused at plan time instead of at parse.

The tests that pinned the divergence now assert the refusals:

- swapuv's gray and packed-alpha test, and chromashift's gray test;
- chromashift's rgba refusal, which now names `yuva444p` (it named `yuva420p`);
- fillborders' unit test, which expects rgba to be refused as `gbrap`;
- shuffleplanes' 766 "outside the table" linear cases, which are now refusals
  naming native's format. Its 3,584-case `query_formats` test also checks
  EdgeFFmpeg's pick: 195 direct, 510 converted and 2,879 refused by name.

Each operator also gained a per-source negotiation test, built on
`tests/helpers/video-negotiation-cases.ts`. It reads native's pick from showinfo
for 17 sources. chromashift uses 16, because it refuses yuva420p, and
shuffleplanes runs the test for three maps. Each source then has one of two
outcomes:

- It runs byte-exact against native rawvideo on the linear, graph, stream,
  actor and timed paths.
- It is refused by name on those five paths and through the same four CLI
  configurations, with no output opened.

The three yuvj sources run only on linear chains, so both outcomes are checked
there only, with no CLI check. Two other changes were needed:

- `tests/unit/video-operator-registry.test.ts` (`fe89971`) used to require every
  `formats()` list to sit inside the 14 executable formats. It now requires a
  non-empty list of negotiable formats, without duplicates, with at least one
  executable member, as `descriptor.ts` documents. This relaxes the check, and
  native lists need it.
- inflate's refusal test (`280c518`) now takes native's expected ERANGE text from
  the host's strerror ("Result too large" on macOS). It still requires
  EdgeFFmpeg to print glibc's "Numerical result out of range". On macOS the test
  therefore accepts that EdgeFFmpeg's message differs from native's. On Linux
  the comparison is unchanged.

**Platform-aware compatibility report.** A contract may declare
`"platforms": [...]`, a non-empty list of distinct `<process.platform>-<process.arch>`
identifiers. A skipped test is not applicable only when every contract naming it
declares `platforms` and none lists the run's platform. Every other skip fails,
including todo, pending and disabled tests. Gating applies only when the host
and the reference's `build-metadata.json` name the same platform. Files and
suites can now be `passed-with-not-applicable` or `not-applicable`, and
validation rejects a suite with no passed test. Not-applicable results never
count as passed tests, passing contracts, bit-exact PCM cases or passing
referenced files. The report's `schemaVersion` is 2. Every suite and contract
row records its platform. The rules are in
[compatibility-report](compatibility-report.md#platform-gated-tests).

The 24 linux/x64-gated contracts declare `["linux-x64"]`. Only
`filter.afade.ipar` has a measured macOS difference: 78 of 302 gains for
`ns=301`. The other 23 scopes attribute the gate to the wave specification, not
to a macOS measurement. On macOS one more fix was needed (`9d0c088`).
asoftclip's alg test built its title from the build metadata, so on macOS the
skipped test did not carry the contract's `(linux/x64)` title, and its skip read
as unexpected. The title is now constant, and the gate and the comparison are
unchanged.

**Records.** `7c5e0e1` adds 118 contracts, so `compat/test-contracts.json` now
has 1,133:

- 108 for the ten operators: their branches' proposed contracts resolved to the
  current titles; the renamed and new negotiation tests, with the reintegration
  scopes; and every unit test in the branches' files;
- 3 for the shared negotiation test;
- 1 for the widened registry check;
- 6 for the platform-aware report.

None of the new contracts is platform-gated. It also adds ten `partial` progress
entries with runtime `node`, because there is no workerd evidence. Each entry
lists the operator's unit and differential files and the shared negotiation
test. `compat/capabilities.json` was regenerated with `npm run reference:extract`,
and only those ten entries changed. Nothing was promoted to `conformant` or
`bitexact`.

**Validation.** Every suite ran on one source snapshot (`47310ec4…26eb`, head
`7c5e0e1`, 2,155 files). The snapshot was identical before the suites, between
them and compat:report, and after compat:report. The host was macOS arm64 with
the pinned reference (sha256 `1b86106f…ab92`) and nvm Node v24.12.0. The
standalone steps did not log their Node version, but they ran from one script,
and the crash trace of their compat:report names Node.js v24.12.0. The final
compat:report logged v24.12.0.

- typecheck, declarations, lint, boundaries and `npm test` (the `npm run check`
  sequence, with JSON output): all passed; unit **2,892/2,892 tests across 250
  files** (86 s for the whole step).
- `npm run test:workers`: **277/277 tests across 110 files** (999 s).
- `npm run test:integration`: **2,081/2,081 tests across 83 files** (866 s).
- `npm run test:differential`: **729 tests across 249 files: 705 passed, 24
  skipped, none failed** (2,709 s).
- `WRANGLER_SEND_METRICS=false npm run workers:bundle`: the dry-run bundle
  passed (wrangler 4.165.0, 1,401.96 KiB); nothing was deployed.

On macOS arm64 that is **5,979 tests across 692 files: 5,955 passed, 24 skipped
and none failed**. The 24 skipped tests are the linux/x64-gated differential tests
of the same ten audio files as before: adynamicsmooth 3, aecho 5, afade 2,
aintegral 2, asoftclip 1, compensationdelay 2, crystalizer 3, extrastereo 2,
haas 2 and stereowiden 2. Every test in the Linux CI JSON of run 45499919847 at
`1cf5b96` still exists on macOS and passes, per file, full test name and
occurrence, except those 24 gated tests. That covers unit 2,805, integration
2,000, differential 626 and workers 264 tests; files that failed to load there
contribute no tests.

**compat:report.** The first `WRANGLER_SEND_METRICS=false npm run compat:report`
stopped with ENOSPC (disk full) during tests-integration, and wrote no report.
After space was freed (about 16 GiB), a second attempt was stopped after about a
minute, because it had started under Node v26.13.1. The third run used Node
v24.12.0, took 4,871 s and passed:

- `developmentValidation` is `passed` (`compatibilityCertified` stays `false`).
  The host and the reference build metadata both name `darwin-arm64`, so the
  platform policy applied.
- All 14 gates passed: reference extraction, the FATE inventory, the FATE audio
  audit, typecheck, declarations, lint, boundaries, worker types, the worker
  bundle, the four test suites and FATE execution (5 of 5 profiles).
- Suites: unit, integration and workers `passed`. Differential is
  `passed-with-not-applicable`: 705 passed, 24 not applicable, 0 failed, 0
  unexpected skips and no missing file. Its ten gated files are
  `passed-with-not-applicable`, and the other 239 files are `passed`.
- Contracts: 1,109 of 1,133 passed. The other 24 are not applicable, and they are
  exactly the 24 contracts that declare `["linux-x64"]`. No contract failed or
  is unverified. Scoped bit-exact PCM cases: 94 of 101 passed, 7 not applicable.
- The source (`47310ec4…26eb`) and the reference were stable across the run.
  Its four Vitest reports equal the standalone run's, per file, full test name,
  status and occurrence.

Free disk space fell to about 3 GiB (3,124 MiB) during the run's tests-workers.
A minute after the run ended it was back at 8,287 MiB. `disk.log` records only
free space, once a minute from 03:20:54Z. It names no process, so the drop is not
attributed to a test or to anything else.

**Linux CI on `1cf5b96`.** GitHub Actions runs 45499928633 and 45499919847 ran
`1cf5b96` on Linux x86_64 (Node v24.22.3, CI-built reference `58295ca5…f966`).
Both concluded **failure**, like the baselines 45402980700 (`b829893`) and
45321289869 (`a70c237`):

| Suite | 45499928633 | 45499919847 | Baseline 45402980700 | Baseline 45321289869 |
|---|---|---|---|---|
| unit | 2,805, 10 failed | 2,805, 10 failed | 2,852, 10 failed | 2,569, 10 failed |
| integration | 2,000, 81 failed | 2,000, 81 failed | 2,000, 81 failed | 2,000, 81 failed |
| differential | 626, 23 failed | 626, 23 failed | 675, 23 failed | 496, 23 failed |
| workers | 264, 25 failed (4 skipped) | 264, 26 failed (4 skipped) | 264, 26 failed (4 skipped) | 264, 26 failed (4 skipped) |

The comparison was made per file and full test name, counting repeated names. It
was then recomputed independently from the same JSON reports. **Neither run has a
failure that is not in either baseline.** No file fails to load that loaded in
either baseline; the same 26 files fail to load in all four runs. Every non-test
gate passed in both runs, and the four test gates failed, as in the baselines.
One workers test is not stable on this head. `tests/workers/simple-video-cli.test.ts`
"matches 1369 Native simple video CLI cases and 42 selector boundaries through
local R2" failed in both baselines and in 45499919847, but passed in 45499928633.
That is the only difference between the two runs.

All 24 linux/x64-gated tests passed in both runs. So did the unit and
differential files of the integration fixes (afade, asoftclip, compensationdelay,
ircam and sds), including the afade `ipar` test and the compensationdelay-wrap
and sds byte-2 differentials. The test counts are lower than at `b829893`
because `1cf5b96` has the ten video reverts: 48 unit and 52 differential tests in
the deferred operators' files are absent. The integration fixes add 1 unit test
(compensationdelay) and 3 differential tests (afade, compensationdelay and sds).
**The 21 follow-up commits and this record have not run on Linux CI**, because
nothing was pushed. Everything they add has macOS evidence only.

**Evidence.** Raw logs, Vitest JSON reports, the compat:report run directory, the
CI artifacts and their comparison, the source snapshots, a disk log and the
scripts are in the git-ignored `.build/video-followup/validate/` of the worktree
`.claude/worktrees/wave1-int`. They are not committed. `receipt.json` there records
the source snapshot with per-file hashes, the reference hashes, each step's
command, exit code and duration, the counts, and the sha256 of every log and JSON
report. The native helpers and probes behind the negotiation and reintegration
evidence are in `.build/video-followup/{video-negotiation,video-reintegrate,platform-report}/`.
Those files are lost if this worktree is deleted, as the wave 1 integration
evidence was. The Linux CI artifacts remain on GitHub for their retention period.

Open after this follow-up:

- **No Linux CI on this branch.** The negotiation fix, the ten operators' new and
  changed tests, the platform-aware report and the asoftclip title change have
  run only on macOS. On Linux the 24 gated contracts should pass, not read as
  not applicable.
- **Linux baseline failures.** The 10 unit, 81 integration, 23 differential and
  25 or 26 workers failures, and the 26 files that fail to load, are still not
  diagnosed. The simple-video-cli workers test passes in only one of the two
  runs at `1cf5b96`.
- **Video storage.** Frames run only in the 14 formats with storage, plus yuvj
  sources on linear chains. Every other native pick is refused by name. That
  covers high bit depth, `gbrap`, `yuva444p`, `yuva422p`, `yuvj444p` as a
  converted target, and the layout-only formats. Those are refusals, not parity.
- **Evidence-only native checks.** The 7,875,125-pick oracle and the 256
  shuffleplanes lists link C helpers against the pinned libavutil. They are not
  CI tests.
- **Operator status.** The ten operators are `partial` with runtime `node`. None
  has workerd evidence. No chain combines two wave 1 filters.
- **Carried over from the wave 1 integration and not changed here.** dcshift and
  aderivative still drop float cases silently on macOS. aderivative's and
  earwax's reservations, aintegral's refusal test and non-finite float input are
  unchanged. So are the shared container gaps, avr's `-f avr` refusal, the review
  notes on field, epx and haas, and the host C compiler that the sox and ircam
  FATE tests need. `merge=union` still governs `git revert` of a registry merge.
- **This worktree.** `git merge` and `git revert` refuse to run while
  `upstream/ffmpeg` is a symlink. `npm run check` still needs the git-ignored
  `.build` artifacts and the submodule, which this worktree reaches through
  symlinks.
- No Modal run, production Cloudflare execution, compatibility certification or
  capability promotion was performed.

The wave 1 record's open items on compat:report on macOS, the deferred video
branches and asoftclip's per-platform title are closed by this follow-up. Its
note that the afade `ipar` test had not run at all is superseded: it passed on
Linux at `1cf5b96`.

An audit of this section and of the follow-up's other doc changes checked them
against the raw logs and JSON reports in `.build/video-followup/validate/`, the
compat:report run, the native helper evidence and the code. Four extra checks
were run, and their logs are in the same directory:

- `audit-shuffleplanes-lists-verify.log`: the 256 native shuffleplanes lists
  were regenerated, byte-identical, and checked against the committed module.
- `audit-ipar-fma-check.log`: the pinned macOS reference's 302 `ipar` gains
  equal the fused formula in every case, and differ from the unfused one in 78.
- `audit-ci-conclusions.log`: `gh run view` reports `failure` for all four
  Linux CI runs.
- `audit-graph-source.log`: a graph-path probe of sources outside the 14
  formats.

It corrected these claims in this section:

- The re-lands are not plain inverses of their reverts. Each one also changes
  the module, the two test files and the doc.
- The negotiation probe test compares picks. It does not run the 830 cases.
- The four CLI checks are two backends, each used in two ways.
- The per-source negotiation tests check the yuvj sources on linear chains only,
  with no CLI check.
- Only graph-path sources that have a frame layout here get the named refusal.
- inflate's ERANGE test accepts a differing EdgeFFmpeg message on macOS.
- The refusal is not shown to come before input reads.
- No log names the processes active during the disk-space drop.

These docs were corrected:

- [compatibility-report](compatibility-report.md): the asoftclip title note was
  stale after `9d0c088`.
- The ten operator docs said every test was rerun on macOS after the Linux runs.
  The re-landed code, including each per-source negotiation test, has run only
  on macOS.
- [shuffleplanes](shuffleplanes.md): two of the 18 refusals are linear only.

It also spot-checked swapuv, chromashift and fillborders, plus limiter. Their
per-source negotiation tests run `.build/reference/ffmpeg` (sha256
`1b86106f…ab92` in this run) and cover these sources:

- rgba, argb, abgr and bgra, which are refused naming native's `yuva444p` or
  `gbrap`;
- gray, which is refused as `yuvj444p` for swapuv and chromashift, and runs
  byte-exact for fillborders and limiter;
- yuv422p and yuv444p, which run byte-exact on all five paths.

Each source must produce native's bytes or a refusal that names native's format.
All four tests passed in the macOS run.

The audit edits came after `receipt.json` was written, so its doc hashes and
`changedAfterValidation` do not cover them. No source file, test, contract or
progress entry was changed by the audit.

### Linux CI: per-platform Native references and the linux-green integration (2026-11-25)

Branch `linux-green/integration` starts at `4c34f7f`, the head of
`feat/initial-implementation`. It was built in the worktree
`.claude/worktrees/lg-integrate`. It merges four work items, each developed on
its own `linux-green/*` branch from W1's head:

- W1 (`81fa9ee` to `13a4723`, fast-forward): the reproducible bootstrap, the
  per-platform pins, the unprivileged pinned-image CI and the Linux probe
  workflow.
- W2 (merge `1403a33`): live Native comparisons resolved through the local pin,
  and the bmp-rle linux-x64 corpus.
- W3 (merge `115d481`): the 14 stored Native corpora recorded per platform, and
  the runtime-node trailing-slash fix.
- W4 (merge `c00d823`): the x86_64 pixel, numeric and glibc hex profiles, and
  the per-architecture resample golden split.

The merges had no textual conflicts. Two commits follow them:

- `8f453a8` (integration): the seven Workers FLAC transform tests and
  `flac-max-public-cli` read the rows of the local pin through
  `flacNativeCorpus` instead of the darwin-arm64 files (below).
- `40a90c7` (integration): time budgets for four MP4 Workers tests, relayed by
  the orchestrator as user-approved (below).

This record was added in `af0e296`, corrected in `1875563` and audited in the
commit after it. All three commits change only this file and skip CI. Run
45623569626 validated their parent, `40a90c7`, on all three jobs.

**Before.** CI run 45548679318 on `4c34f7f` failed 139 tests: 10 unit, 81
integration, 23 differential and 25 workers. Another 26 files failed to load
(2, 2, 16 and 6), and the beforeAll hook of `workers/flac-max-remux` skipped its
4 tests. The triage assigned every failure to one of 15 causes. The largest was
the darwin-arm64 reference pin (`1b86106f…`), asserted on Linux by 15 live tests,
the BMP and MP4 helpers and 16 stored macOS corpora. The others were the
`aarch64` pixel profile used against an x86_64 reference, x86 float-to-int64
casts, glibc hex `strtod`, V8 `Math.sin` in the dbl resampler, missing generated
inputs, a `TMPDIR` test bug, tests run as root in CI and the Linux
trailing-slash errno.

**Per-item CI runs** (each item on top of W1; full `ci.yml`):

| Run | Head | unit | integration | differential | workers |
|---|---|---|---|---|---|
| 45584128527 (W1) | `13a4723` | 10 failed of 2,913 | 16 failed + 1 load | 22 failed + 16 load | 19 failed + 6 load |
| 45595080726 (W4) | `c1461cf` | 2,930 + 11 n/a of 2,941 | 7 failed + 1 load | 13 failed + 16 load | 12 failed + 6 load |
| 45599621557 (W2) | `fb0b03c` | 10 failed of 2,913 | 16 failed of 2,081 | 17 failed of 729 | 16 failed of 277 |
| 45611783376 (W3) | `23fd9e1` | 10 failed of 2,916 | 9 failed + 1 load | 14 failed + 16 load | 17 failed + 6 load |

Each run failed only on the other items' tests, with one exception. In W2's run,
7 MP4 Workers cases exceeded their budgets: 5 of the 7 `mp4-stream-id` ID rows at
30 s, and `mp4-language` and `mp4-negative-map` at 60 s.

**After.** Two full `ci.yml` runs ran on the integration branch:

- **45614856468 on `8f453a8`.** The reference job's linux-x64 compat:report
  failed only on time: `workers/mp4-language` and `workers/mp4-negative-map` hit
  their 60 s budgets. Every other suite passed: unit 2,933 and 11
  not-applicable of 2,944, integration 2,081 of 2,081, differential 729 of 729,
  workers 275 of 277. Because the Workers suite failed, the report also marks
  all 183 Workers contracts failed: 961 contracts passed, 183 failed and 11 were
  not applicable. No contract outside the Workers suite failed. The run's
  foundation and workers jobs were cancelled 36 s after they started.
  `40a90c7` had already been pushed by then. The workers job would only have
  repeated the two timeouts, and run 45623569626 ran both jobs on `40a90c7`.
- **45623569626 on `40a90c7`.** All three jobs passed.
  - In the reference job, the tagged build described as `n9.0.2`, and
    `bootstrap --check` matched ffmpeg `5e43da9a…`, ffprobe `0895f870…` and the
    six pinned libraries to the linux-x64 pin.
  - The foundation job passed `npm run check`: typecheck, declarations, lint,
    boundaries and unit (2,933 passed and 11 skipped of 2,944).
  - The workers job passed `workers:types --check`, `test:workers` (277 of 277
    in 110 files) and `workers:bundle`.

  The reference job's linux-x64 compat:report passed developmentValidation on an
  x64 runner with Node v24.22.3, with source and reference stable and FATE
  passed:
  - unit 2,933 passed and 11 not-applicable of 2,944;
  - integration 2,081 of 2,081;
  - differential 729 of 729;
  - workers 277 of 277;
  - contracts 1,144 passed and 11 not-applicable, 0 unexpected skips. The 11
    are exactly the contracts gated to darwin-arm64: the combined pre-checkpoint
    resample digests.

  The slowest MP4 Workers cases took 30.6-31.6 s per `mp4-stream-id` row, 77.6 s
  for `mp4-language`, 77.7 s for `mp4-negative-map` and 49.9 s for
  `mp4-copy-cli`.

The darwin-arm64 regression ran `npm run compat:report` on macOS at `8f453a8`
(Apple M4, Node v26.13.1). developmentValidation passed, with source and
reference stable:

- unit 2,933 passed and 11 not-applicable of 2,944;
- integration 2,081 of 2,081;
- differential 705 passed and 24 not-applicable of 729;
- workers 277 of 277;
- contracts 1,120 passed and 35 not-applicable, 0 unexpected skips. The 35 are
  exactly the contracts gated to linux-x64: the 24 Linux-recorded differential
  contracts and the 11 x64 dbl resample pins.

`40a90c7` changes only the four timeouts; its four files pass 11 of 11 on macOS.

**Per-platform provenance model.**

- `compat/reference-pins.json` pins each Native reference: darwin-arm64
  (ffmpeg `1b86106f…`, ffprobe `9cb672fd…`, libavutil.a `b8864b17…`) and
  linux-x64 (ffmpeg `5e43da9a…`, ffprobe `0895f870…`, libavutil.a `b0f1b008…`,
  image `node@sha256:9d266751…`), with six pinned libraries each. No tool writes
  it; `compat/capabilities.json` is rewritten by compat:report and pins nothing.
- `pinnedReference()` (`tests/helpers/reference-identity.ts`) checks
  `.build/reference/build-metadata.json` against `compat/upstream.lock.json`, the
  configure flags, the host platform and arch and the binary hashes, then
  requires exactly one pin. A Linux run can no longer pass on the darwin hash,
  or the reverse. `bootstrap --check` compares ffmpeg, ffprobe and all six
  libraries; CI's tagged build reproduces the linux-x64 pin
  (`git describe` gives `n9.0.2`).
- Darwin corpora stay where they were, and every darwin data file is
  byte-identical. Only hashes of tracked sources changed. W3 regenerated seven
  self-hashing darwin corpora on macOS, which re-recorded each generator's sha256
  in its provenance and manifest. W2 updated three source hashes in
  `bmp/provenance.json`. Linux corpora live in
  `<corpus>/linux-x64/` with their own manifest and provenance: the verbatim
  build metadata, the pin id, the generator's sha256, the image digest, uid, CPU,
  kernel and the run id. Sixteen exist: bmp, clock-expression-hex,
  default-channel-layout, the seven FLAC transform corpora, node-input-directory,
  node-output-directory, node-permissions, reference-metadata,
  wav-channel-layout and wav-channel-mask.
- Only the tracked generators write them, through
  `tools/differential-runner/platform-corpus.mjs`. A committed linux-x64 corpus
  must come from job `corpora` of workflow `Linux probe` on a real CPU in the
  pinned image. The check runs when a corpus is written and again whenever a
  committed corpus is read. Local Docker Desktop output runs under Rosetta and
  is a draft only.
- Tests select the corpus of the verified local pin with no fallback. A missing
  one fails with `Missing linux-x64 corpus …`. They also check the darwin rows
  as darwin-arm64 evidence on every host. A static unit test checks that every
  linux-x64 provenance names the Linux pin and every darwin one the darwin pin.
- Platform arithmetic is selected from the reference build:
  `referencePixelArithmetic()` (2,432 aarch64 and 2,560 x86_64 matrix cases), the
  `linux-x64` numeric profile (native's `Expected int64 for frames:a` rejection of
  counts that round to 2^63), the glibc 2.36 hex `strtod` rule, and the BMP row
  alignment from the reference's `config.h` (16 on darwin, 64 on linux-x64).
  The 11 combined resample digests are arm64-only; 11 s16/flt digests run
  everywhere; 11 x64 dbl digests are regression pins recorded from the current
  implementation, not pre-checkpoint evidence.

**Integration change (`8f453a8`).** The seven Workers FLAC transform tests and
the launcher test read the darwin-arm64 `cases.json` and `scalar.json` on every
host, so a linux-x64 run compared Edge with darwin-recorded rows. They now read
the rows of the local pin, from the corpora of run 45607125330. The rows that
differ between platforms are the 4 dblp rows of flac-aformat-rate and the 10
default-profile `-ar` rows of flac-max-combined, all explicit Edge rejections.
No row, count or byte comparison changed. The Docker draft passed (7 Workers
tests, 5 launcher tests).

**MP4 Workers budgets (`40a90c7`).** These four files first loaded on Linux with
W2. On GitHub's x86_64 runners they failed only on time:

- Probe 45613181838 timed one `mp4-stream-id` row. The Worker dispatch took
  27.1 s on an AMD EPYC 9V74 runner against 6.2 s on an Apple M4. Native ffmpeg
  took 1.1 s and ffprobe 2.1 s.
- Each dispatch makes about 283 bounded 17-byte R2 range reads through Miniflare.
  Moving Miniflare's storage to tmpfs saved only about 10% (probe 45613941572),
  so the cost is runner throughput, not disk.
- With 120 s and 180 s budgets, all 11 cases pass on real x86_64 with no
  assertion change (probe 45619989193): `mp4-stream-id` 29.8-31.2 s per row,
  `mp4-language` 76.6 s, `mp4-negative-map` 77.0 s, `mp4-copy-cli` 48.5 s.

**Budget changes.** Only timeouts changed; no case list, matrix or assertion
did.

- The orchestrator relayed this budget change to the integration work as
  approved by the user: `mp4-stream-id` goes from 30 s to 120 s per case, and
  `mp4-language`, `mp4-negative-map` and `mp4-copy-cli` go from 60 s to 180 s.
  `40a90c7` applies it, with the values the probe above had already
  validated. The reasons are the Linux timings above: at the old
  budgets, run 45599621557 timed out 5 of the 7 `mp4-stream-id` ID rows together
  with `mp4-language` and `mp4-negative-map`, and run 45614856468 timed out the
  last two. In run 45623569626 the same tests took 30.6-31.6 s, 77.6 s, 77.7 s
  and 49.9 s. The plan's recorded user decisions do not include this change
  (see the open items).
- This is the same kind of change as decision 6 of the plan, which the user
  approved earlier. That decision raised `simple-video-cli`, `signed-video-time`,
  `video-option-order` and `video-streamcopy` from 60 s to 180 s (`d257ed8`),
  after they measured 46.6-54.4 s on CI. They measured 61.0 s, 54.0 s, 49.6 s
  and 50.9 s in run 45614856468, and 59.1 s, 52.7 s, 48.3 s and 52.3 s in run
  45623569626.

**Open items.**

- **Tight budgets.** Some budgets have little headroom on the runner, for example
  `workers/timed-video-backend` at 37.8-38.1 s of 60 s.
- **MP4 budget approval.** The approval of the `40a90c7` budgets is recorded
  only as the orchestrator's relay, in `40a90c7` and `1875563`. The plan's
  recorded user decisions do not include it, and the audit below could not
  confirm it with the user. Without these budgets, the two `8f453a8` failures
  come back. The `mp4-stream-id` rows, at 29.8-31.6 s against 30 s, might fail
  as well.
- **Darwin-only stored corpora.** 83 entries under `compat/behavior-specs`
  record the darwin-arm64 pin and have no `linux-x64/` corpus, for example
  flac-max-remux, flac-max-selection, flac-max-remix, mp4-demux, mp4-mux, h264,
  simple-video-cli and video-streamcopy. 71 of them name no other pin. The
  other 12 also carry x86_64 records that name the linux-x64 binaries, and
  these records predate this work: complex-video-worker, the six
  filter-*-worker files, resize-inverse-worker, transpose-worker,
  video-stack-worker, timed-frame-sync and video-setpts. Some tests read these
  entries on linux-x64 and compare Edge with their darwin-labelled rows. They
  pass, but they are not linux-x64 Native evidence. Moving them would need the
  generators parametrized through `platform-corpus.mjs` and a corpora-job run.
- **Job summaries.** In the foundation and workers jobs, vitest's GitHub reporter
  cannot write `$GITHUB_STEP_SUMMARY` (EACCES), because the file is root-owned
  and the tests run as node. It is a warning only; no job summary is written.
- **BMP row alignment.** linux-x64 Native aligns BMP rows to 64 bytes and darwin
  to 16. The tests pass the reference's value to `decodeBmp`. The CLI and
  `createMediaBackend` cannot set it and always use 16, so a malformed RLE BMP
  through the CLI would diverge on Linux. No test exercises that path.
- **Trailing slash on a dangling symbolic link.** runtime-node does not probe
  through a link, so Edge reports 254 where linux-x64 Native would likely report
  EISDIR. No Native evidence covers it.
- **Numeric profile edges.**
  - Under linux-x64, Edge rejects a frame count that rounds to 2^63 before
    opening any input. Native opens its inputs first, so a command that also
    names a missing input gets a different error from each.
  - Under darwin-arm64, Native accepts counts from 2^63 to 2^63+1024 (stored as
    INT64_MAX) and Edge rejects them. This predates the work and is unchanged.
- **dbl resampling.** Edge's dbl coefficients depend on the host CPU through V8
  `Math.sin`. Whether to make them host-independent is a separate open decision.
- **FMA inference.** The FMA-contraction explanation for the 4 differing dblp
  rows of flac-aformat-rate is an inference, not confirmed from the objects.
- **Self-hashing generators.** Seven darwin corpora record their generator's
  sha256: reference-metadata, wav-channel-layout, wav-channel-mask,
  default-channel-layout and the three node-* corpora. Changing one of those
  generators needs a macOS regeneration and a new corpora-job run. The linux-x64
  side is broader. Tests compare the generator sha256 recorded in every
  linux-x64 corpus, except clock-expression-hex, with the tracked generator
  (`selectNativeCorpus`, `flacNativeCorpus` and `readBmpRleProfiles`). Changing
  any of those 15 generators, including bmp-rle and the seven FLAC transform
  generators, therefore needs a new corpora-job run. `bmp/provenance.json` also
  pins the bmp-rle generator as a source and 16 BMP test files as recipes, so
  editing any of them means updating that record.
- **Bootstrap lint.** `tools/bootstrap/bootstrap.mjs` has an unused variable
  near line 260. `npm run lint` does not cover `tools/`.
- **Probe branches.** `linux-probe/w1-fix`, `linux-probe/w2`, `linux-probe/w4`
  and `linux-probe/corpora` hold probe configurations and branch-scoped
  reference caches. `linux-probe/w2` also holds the timing probes above. None
  is for merging.
- **CI duration.** The reference job now takes about 2 h 35 min, including
  integration 29 min, differential 70 min and workers 46 min inside
  compat:report. The workers job repeats test:workers in 35 min.
- **Unpinned live H264 and pixel checks.** `verifyH264Reference()` and
  `referencePixelArithmetic()` check `build-metadata.json` against the local
  binaries and the upstream commit, but not against `compat/reference-pins.json`.
  The live H264 and pixel tests therefore accept any consistent build at the
  pinned commit. In CI, `bootstrap --check` enforces the pin before any test
  runs. This predates the work.

**Audit (2026-11-26).** An adversarial audit of `1875563` changed only this
section. It found no weakened test and no evidence recorded on one platform but
labelled as the other's. It checked the following:

- **Tests.** Every changed test file was compared with `4c34f7f`. No assertion,
  row, count or comparison matrix was removed or loosened.
  - The only new skips are the approved resample split (`skipIf` on
    `process.arch`).
  - The only new time budgets are the four approved 180 s budgets and those of
    the four MP4 files in `40a90c7`.
  - No Vitest configuration changed.
  - Every test of baseline run 45548679318 is still present in run 45623569626,
    and each test name occurs as often as before.
  - `compat/test-contracts.json` keeps all 1,133 base contracts and adds 22. The
    11 combined resample contracts are gated to darwin-arm64: the existing one
    and 10 of the new ones.
- **Provenance.** All 60 files of the 16 committed linux-x64 corpora are
  byte-identical to the `linux-x64-corpora` artifacts of the corpora jobs they
  name:
  - run 45607125330 for 14 corpora;
  - run 45596404811 for bmp;
  - run 45592397699 for clock-expression-hex.

  Each of those jobs recorded a real x86_64 CPU, uid 1000 and the pinned image.
  Regenerating wav-channel-mask and wav-channel-layout on macOS reproduced their
  tracked darwin files byte for byte, provenance included.
- **This section.** Its counts and timings match the following:
  - the job metadata and reference-evidence artifacts of runs 45548679318,
    45584128527, 45595080726, 45599621557, 45611783376, 45614856468 and
    45623569626;
  - the job logs of 45623569626;
  - the probe artifacts;
  - the macOS report at `8f453a8`.
- **CI.** Every action is pinned to the commit of its tagged release. Every job
  uses the same image digest. Both workflows set `contents: read`, and every
  checkout sets `persist-credentials: false`. The probe workflow validates the
  `.github/linux-probe.json` values it interpolates into shell steps.

The approval of the `40a90c7` budgets remains unconfirmed (see the open items).

### Public BMP reference row capacity (2026-12-04)

Closed the CLI BMP row-alignment gap recorded in the Linux CI open items above.
`createMediaBackend` now forwards its validated `bmpRleLineAlignment` to every
BMP decoder invocation. The default follows the selected reference numeric
profile (16 for darwin-arm64, 64 for linux-x64); callers can explicitly select
8, 16, 32 or 64 without execution-host detection. Packet copy still bypasses
decoding. See [BMP scope](bmp.md).

Validation on darwin-arm64:

- `bootstrap:check` verified the reference binaries, all six reference libraries,
  the upstream checkout, dependencies and both Wasm codecs against their pins.
- `npm run check` passed: 254 unit files, 2,933 tests passed and 11 platform-gated
  tests skipped. This run started before the BMP edits; post-edit validation is
  recorded separately below rather than treating the source as frozen.
- The new differential test matches all 1,536 cached controlled Native allocator
  profiles through the public command path, plus 1,152 reference-default cases.
- The new local workerd test matches 336 commands without Node compatibility,
  including explicit overrides and both reference defaults.
- Four BMP differential files and the existing R2 transactional BMP CLI Worker
  test passed together: five files, six tests. The existing Worker test retains
  its 54 output cases and six failure/recovery controls.
- After all source and test edits, the four TypeScript checks and ESLint over
  all five changed TypeScript files passed; `git diff --check` was clean.

These scoped checks do not certify full BMP compatibility, production Workers
limits or completion of the detailed design. The tracked capability manifest
still contains 2,499 entries: 2,284 unimplemented and 215 partial, with no
conformant or bitexact certifications. The broader completion objective remains
open, including the codec/container/filter/protocol inventory, full CLI
semantics, production resource evidence, FATE coverage and project-wide license
verification.


### BMP color conversion and packed RGB input (2026-12-04)

An isolated worktree integrates public BMP color conversion and direct pal8 /
little-endian RGB555/565/444 input conversion. The original worktree remains
frozen for its ongoing full compatibility report; its results must not be
attributed to this later source. The isolated worktree uses its own pinned
upstream checkout and copy-on-write reference/codec artifacts, verified by
`bootstrap:check`. No Native or external server is used by media execution.

The first integrated color stage passed `npm run check` (2,939 unit tests,
11 existing platform-gated skips) and 33 focused tests. The subsequent packed
RGB stage passed the same check (2,942 unit tests, 11 platform-gated skips),
21 new Node tests and 12 new local workerd tests. Both checks include all four
TypeScript configurations, declaration emission, ESLint and package boundaries.
The new conversion evidence and remaining gaps are detailed in [BMP scope](bmp.md).

Comparison contracts retain all 1,155 prior entries and add 57 scoped entries:
27 for public RLE profiles/color/palettes and 30 for packed RGB input. The four
pixel-format entries pal8/rgb555le/rgb565le/rgb444le now track their tested partial
implementation; no conformant or bitexact certification is assigned. General
codecs, containers, filters, protocols, CLI semantics, production resource
verification and full FATE coverage remain part of the completion objective.

### Rawvideo indexed/packed color integration (2026-12-04)

The new shared input conversions also run through the existing public rawvideo
backend. Eight Node tests compare all 3,360 commands with live pinned Native,
including complete framecrc headers and packet clocks. Twelve local workerd/R2
tests pass the same 3,360 comparisons and four publication/integrity controls.
Four distinct frames, per-frame palettes, fourteen output formats, widths
3/8/17, 30000/1001, default/scalar and all/two/zero/input-time/output-time
selection are retained. See [raw indexed color scope](raw-indexed-color.md).

All four TypeScript configurations and ESLint over the four new TypeScript files
passed. No production code changed after the packed RGB stage; these tests prove
its integration with raw packet reading, time selection and framecrc. Twenty
new comparison contracts resolve exactly to the twenty passed assertions,
bringing the retained contract list to 1,232 (all 1,155 prior entries preserved).
The full Workers run started before this new Worker file was added, so its
results and this file's targeted results are separate evidence. The original
worktree's full compatibility report still tests its earlier frozen source.

### Frozen RLE source full validation completed (2026-12-04)

The original worktree's full report completed successfully at
`.build/evidence/2026-12-03T18-52-56.197Z-568c3431-beae-43b4-af37-42211593ddfa/`.
All fifteen gates passed, including five reviewed FATE profiles. Unit 2,933,
integration 2,081, differential 707 and Workers 278 tests passed: 5,999 total,
with 35 platform-not-applicable skips (11 unit, 24 differential). All 1,155
existing comparison contracts resolve: 1,120 passed and 35 not applicable.
Source and reference were stable; the gate log and suite evidence hashes were
verified. Source SHA256 is
`9740fdf54e79edc044bf309f80726650c3261a38205bee9118d6872e29d32155`;
report SHA256 is
`f9e3520bafc1fc5e5a6445bf3f5587cae0696509d2d39b4b0091a8e242ffbc13`.
This frozen RLE-profile source predates the color/packed/framecrc changes below;
it does not certify that later source or full FFmpeg compatibility.

### BMP framecrc and copy dimension metadata (2026-12-04)

BMP image2pipe now supports framecrc with implicit/rawvideo encoding, BMP
re-encoding and packet copy, including non-bitexact software headers. Named
Node and local workerd/R2 matrices each match all 12,096 valid Native outputs.
A dimension-only fresh decoder probe allows copy to retain Native metadata when
pixel decoding fails: twelve mutations match 432 further Native outputs per
path, with 384 valid-copy outputs checked after the probe change. See
[BMP framecrc scope](bmp-framecrc.md).

The preceding color/packed worktree's full Workers run passed 300/300 tests in
115 files. It finished before the new raw indexed and BMP framecrc Worker files
were introduced; their targeted results are separate evidence. The new framecrc
code also passed the prior unit/check gates and all 21 existing BMP regression
tests in thirteen Node/Worker files. Final checks after the dimension-probe API
addition are recorded with the integration evidence, rather than attributing
the earlier frozen report to this source. No compatibility status is promoted
to conformant or bitexact; production resource and broad conformance work remain.

### BMP stream-info prefixes and bounded rawvideo rate clocks (2026-12-04)

BMP copy/framecrc now distinguishes headers that preserve prior dimensions,
reset them or establish a pixel format. Incomplete first headers trigger bounded
metadata scanning through the same pinned source, without decoded pixels or a
cached prefix. Default Native 5,000,000-byte / five-second limits include the
whole crossing packet and rounded microsecond duration. Node and local
workerd/public R2 each match 15,552 malformed-prefix outputs, 612 palette/mask
outputs and 54 limit-boundary cases. Cancellation and changed/same-content input
generation replacement fail before output provisioning. See
[BMP stream-info scope](bmp-stream-info.md).

Positive decimal/fraction video rates now follow Native bounded approximation
and the INT_MAX retry. A pinned libavutil C oracle verifies 197 inputs in Node
and workerd. Rawvideo distinguishes demux timestamps from inferred encoding
cadence; 320 complete Native CLI outputs per Node/R2 cover twenty rates and four
input counts. Copy preserves the existing buffered-probe duration transitions
and seek flushing. The fixed 12,768-byte probe state must fit the resident budget
before input/output I/O; copy/forced-rate paths skip it. See
[video-rate scope](video-rate-approximation.md).

The original rejection assertion for `1001001/999983` was retained as a stronger
exact Native-result assertion, `939053/938098`. An initial average-rate-only
implementation failed existing rawvideo regressions and was replaced with the
bounded standard-rate probe; all thirteen tests across five rate/rawvideo
Node/Worker files subsequently passed. The larger R2 count matrix initially
exceeded the default five-second test deadline. Its 320 comparisons now run as
four independently named eighty-case assertions, preserving that deadline and
all input cases. The final nine rate/resource assertions passed. Earlier failed
logs remain in `.build/bmp-streaminfo/`.

Comparison contracts retain all 1,387 preceding entries and add 44 named
assertions, totaling 1,431. The regenerated manifest still tracks 2,499 features:
2,280 unimplemented and 219 partial; no conformance certification is assigned.
These are finite scoped comparisons, not full probing/rate compatibility or
production resource evidence. The independent full report in the completion
worktree remains tied to source
`ce5e14be13bad22611ed916afc2bdccd0a9b084ba5e35eee34da815bcc584b17`,
which predates this wave. Its results must not certify the later source.

After the final rate-probe budget change, `npm run check` passed all four
TypeScript configurations, declaration emission, ESLint, package boundaries
and 2,951 unit tests in 261 files; eleven existing platform-gated tests were
not applicable on this host. `git diff --check` passed. Targeted evidence resolves
all 44 new contracts exactly to passed assertions and verifies byte-for-byte
preservation of the preceding 1,387 contract objects. Source/reference hashes,
report hashes and the scoped receipt are stored in `.build/bmp-streaminfo/`.

### Signed colon video-rate syntax (2026-12-04)

The shared video-rate parser now implements Native's signed32 colon-ratio path,
including integer rather than floating reduction, signed normalization, the
INT_MAX retry, and scanf-compatible whitespace boundaries. A trailing newline
is checked as actual trailing input; JavaScript's end-anchor behavior does not
silently accept it. Full expressions and C scanf overflow outside signed32 remain
open rather than being described as supported.

Node and local workerd each pass 166 pinned libavutil comparisons covering the
signed extrema, signs, zeros, whitespace and invalid syntax. The C oracle now
passes complete test strings in separate process arguments so whitespace is
preserved; all 197 prior approximation cases still pass. Each Node/public R2
path also passes 96 complete rawvideo and 72 BMP CLI comparisons. The matrices
retain all input counts, codec paths, limits and header variants and check R2
publication/staging cleanup. See [rate syntax scope](video-rate-approximation.md).

Twelve exact assertion contracts are added without changing the preceding
1,431 objects, bringing the total to 1,443. Capability extraction retains
2,280 unimplemented and 219 partial features with no conformance promotions.
The frozen completion-worktree report predates these changes and remains
separate evidence; none of its results certifies this later source.

Final `npm run check` passed all four TypeScript configurations, declaration
emission, ESLint, package boundaries and all 2,951 unit tests in 261 files;
eleven existing platform-gated cases were not applicable. `git diff --check`
passed. All twelve new contracts resolve to passed assertions with complete
preservation of the preceding contract objects. Scoped evidence, source and
reference hashes are recorded under `.build/video-rate-colon/`.

### Bounded video-rate expressions and profile propagation (2026-12-04)

The shared parser now connects the existing av_expr evaluator for scientific,
arithmetic, function/state and SI/hex rate expressions. A zero/infinite initial
approximation triggers a fresh parse/evaluation at INT_MAX, preserving Native's
state-reset semantics. A stateful retry fixture distinguishes this from reusing
a compiled context. The selected reference numeric profile is forwarded through
rawvideo/BMP inputs, forced decoder rates, output rate/max-rate options and the
legacy, replay and timed graph planners.

Node and local workerd each match 109 pinned libavutil expressions, including
lazy branches, finite loops, deterministic random state, whitespace and failures.
Each Node/public R2 path also matches 288 complete rawvideo outputs and 216 BMP
outputs. Eighteen input expressions retain all four raw input counts, all codec
paths, zero/two BMP limits and header variants. BMP assertions are divided by
codec while retaining the default five-second test deadline. All twenty final
new assertions passed. See [rate expression scope](video-rate-approximation.md).

Twelve additional whitespace fixtures exposed an existing decimal fast-path
issue: JavaScript's end anchor accepts a position before a final newline, which
incorrectly increased the decimal denominator. Fast matches now require complete
input consumption; the same cases pass through the Native-equivalent evaluator.
An intermediate test run completed all comparisons but failed its count checks
because eighteen CLI expressions had been included while expected totals still
assumed eight. The expected counts now describe all eighteen cases; none were
removed. Earlier logs remain under `.build/video-rate-expression/`.

Separate unit and eight-command R2 controls verify explicit profile routing,
including an override independent of pixel arithmetic. Linux-labelled controls
are routing evidence, not new Linux Native numerical comparisons. Unit guards
cover input length, NUL, invalid profiles and evaluation exhaustion. Existing
`1+2` and `1e3` rejection inputs were retained as exact 3/1 and 1000/1 assertions.
The prior 197 approximation and 166 colon cases pass in Node/workerd, and three
existing Native complex-graph/output-clock regression files pass unchanged.

Twenty comparison contracts preserve all 1,443 previous objects, totaling
1,463. Capability extraction retains 2,280 unimplemented and 219 partial entries;
no conformant/bitexact status is assigned. Unrestricted expression resources,
all diagnostics, wall-clock-dependent values, complete graph/container cadence
inference and production resource measurements remain open. The older frozen
completion-worktree full report remains evidence for its own source only.

After the whitespace correction and final test partition, `npm run check`
passed all four TypeScript configurations, declaration emission, ESLint,
package boundaries and 2,954 unit tests in 262 files; eleven existing
platform-gated tests were not applicable. `git diff --check` passed. The scoped
receipt verifies all twenty new contracts against passed assertions and exact
preservation of the prior objects. Source/reference/evidence hashes are in
`.build/video-rate-expression/`; they do not substitute for a full new-source
compatibility report.

### Frozen color/packed/framecrc full validation completed (2026-12-04)

The independent completion-worktree report finished with all fourteen gates
passed and stable source/reference snapshots. It is stored at
`.build/evidence/2026-12-03T20-44-11.820Z-6f5df470-04c3-4525-adfe-d4a2ba9ec6ab/`.
Unit 2,947, integration 2,081, differential 816 and Workers 393 tests passed:
6,237 total, with 35 platform-not-applicable cases. All 1,387 contracts resolve
(1,352 passed, 35 not applicable), and five reviewed FATE definitions executed.
Gate-log and suite-evidence hashes were verified and the evidence was copied
back without modifying the frozen worktree. Source SHA256 remains
`ce5e14be13bad22611ed916afc2bdccd0a9b084ba5e35eee34da815bcc584b17`;
report SHA256 is
`20e34460b6f768737a9d1c00e4cb337aa95d83c7581f3998911da43bc18df26c`.
This predates stream-info, rate-expression and PNG changes; none is certified
by that report, and project-wide compatibility remains uncertified.

### PNG decoding with a separately pinned auxiliary oracle (2026-12-04)

A public asynchronous decodePng API now handles all fifteen standard legal
PNG color/depth pairs, all five byte filters, palette/transparency and Adam7
passes. Output is owned tight storage, with byte and timestamp snapshots before
awaiting decompression. Five gray-alpha/high-depth wire layouts are added.
Web DecompressionStream replaces any need for FFmpeg or Node at runtime.
Budgets preflight owned packet/output/inflated/predictor/chunk payloads before
inflation, reject excess/truncated scanlines and observe cancellation. See
[PNG scope and setup](png.md), including the remaining resource limitations.

The canonical reference has PNG disabled because autodetection disables zlib.
It is unchanged. A minimal auxiliary build from the same clean pinned upstream
is recorded separately in compat/png-reference-pins.json, with flags, artifacts,
compiler, OS build, SDK zlib stub and header/runtime versions. The build command
is npm run reference:png and does not update reviewed pins. Initial auxiliary
provenance is Darwin arm64 only; Linux Native provenance remains to complete.
Native comparison contracts explicitly gate this scope instead of treating an
unavailable oracle as successful. The initial canonical-oracle failure log is
retained. A misdirected configure invocation was corrected by quarantining only
new, baseline-absent outputs under .build/png/misdirected-configure before
building in the dedicated directory; existing source and reference paths were
not replaced.

Node and local workerd/R2 each match 956 complete auxiliary Native raw outputs:
900 format/depth/filter/Adam7/size/transparency cases and 56 packed-row padding
cases. An initial nonzero-padding test exposed lost monochrome wire padding;
noninterlaced rows now preserve the Native bytes without masking comparisons.
R2 controls prevent publication after cancellation, budget failure, changed or
same-content generation replacement, and write failure. Unit coverage also
checks CRC policy, bounded inflation, Buffer ownership, bigint timestamp
snapshots, cancellation and high-depth layouts. All 42 final assertions pass.

Forty-two contracts retain all preceding 1,463 objects, totaling 1,505. PNG and
five additional pixel wire formats move to partial: 225 partial and 2,274
unimplemented capabilities, with no conformance/bitexact certifications. PNG
encoding, CLI/registry/image-stream integration, APNG/LOCO/ancillary/color/text
metadata, full malformed-input parity, Linux Native provenance and production
heap/CPU measurements remain incomplete. Direct codec and R2 fixture execution
does not imply a connected PNG FFmpeg command backend.

The first post-registration check passed type/declaration/lint/boundary gates
and 2,958 unit assertions but failed one contract-description policy assertion.
New platform-scoped contract descriptions lacked the required explicit wording
that other platforms are reported as not applicable. The descriptions were
corrected without modifying that test, its requirement or the preceding 1,463
contract objects. The failed log remains in `.build/png/check-complete.log`.
Final verification is recorded after rerunning the complete check.

After correcting the platform-scope descriptions, the complete `npm run check`
rerun passed all four TypeScript configurations, declaration emission, ESLint,
package boundaries and 2,959 unit tests in 263 files; eleven existing cases were
platform-not-applicable. No test assertion or deadline was weakened. `git diff
--check` passed. The scoped receipt verifies 42 passed new contracts, unchanged
preceding objects, auxiliary artifact hashes and the unchanged canonical reference.
These checks do not certify full PNG or project completion.

### PNG image2pipe command integration (2026-12-04)

openPngStream now scans PNG chunk headers and extents before allocating one
bounded packet, preserving bigint frame clocks and closing without reading an
unrequested next image. createMediaBackend dispatches explicitly declared PNG
image2pipe to decode/rawvideo and opaque PNG copy paths, supporting rawvideo,
framecrc and explicit image2pipe output. Default image2pipe MJPEG encoding stays
unsupported rather than silently choosing rawvideo. Frame-count selection,
supported pixel conversions, maps, overwrite policy and software/bitexact
headers use the existing transactional output-group lifecycle.

A separate CLI oracle extends the same pinned upstream in
.build/png-cli-reference. Its configuration/artifact/compiler/OS/zlib provenance
is recorded in compat/png-cli-reference-pins.json; canonical and decoder-only
references remain unchanged. Both reviewed PNG auxiliary profiles are Darwin
arm64 only. The shared verifier now independently checks each profile, rather
than reusing verification of one binary for the other. See [PNG CLI scope](png.md).

Each Node/public R2 path matches 2,904 complete CLI commands: 2,160 default-format
cases across all fifteen standard color/depth pairs, 672 color conversions and
72 CRC/default-encoder/copy cases. Three differently colored images exercise
zero/two/all output limits, interlace, integer/fractional/expression rates and
both header variants. RGB transparency keys follow the per-frame source seed,
and RGB/palette RGBA outputs must include actual zero-alpha pixels. The CLI
follows Native's default unchecked chunk-CRC policy while the direct codec API
retains its strict default; IHDR/IDAT/IEND CRC-only damage is compared explicitly.

The first default-format matrix completed its comparisons but had an incorrect
expected total. The corrected matrix retains every combination and expands to
all-frame selection and distinct source images. A 112-command R2 transparency
matrix reached the default five-second deadline, so scalar/default paths now
use separate 56-command assertions with the same deadline and all 672 cases.
Earlier logs are preserved under .build/png-cli. No old assertion was weakened.

Eight R2 fault controls abort before publication after cancellation, write
failure and changed/same-content source generation replacement, for decode and
copy. Five new unit assertions cover framing/reads/clocks, truncated tails,
cancellation, budget preflight and path rejection. The path guard uses a separate
sufficient-budget instance so the resource check cannot make it vacuously pass.
The combined decoder/CLI regression run passed 145 assertions; expanded CRC and
actual-alpha fixtures subsequently pass their targeted runs. Prior PNG decoder
outputs remain separately pinned and covered by that combined run.

One hundred three new contracts retain all preceding 1,505 objects, totaling
1,608. Capability counts remain 225 partial and 2,274 unimplemented; no conformance
status is promoted. PNG encoding, complete detection/registry integration,
time/rate/filter options, dynamic decode formats, ancillary/aspect/color metadata,
malformed stream-info recovery, Linux Native provenance and production heap/CPU/
R2-operation measurements remain open. These scoped command paths do not complete
the project or certify the later source with an earlier frozen full report.

Final `npm run check` passed all four TypeScript configurations, declaration
emission, ESLint, package boundaries and 2,964 unit tests in 264 files; eleven
existing platform-gated cases were not applicable. `git diff --check` passed.
The scoped receipt in `.build/png-cli/` resolves all 103 new contracts against
the latest applicable assertion results and verifies unchanged preceding objects,
canonical reference artifacts and decoder-only oracle, alongside the distinct
CLI oracle hashes. This is not a full report for the current source or a project
completion/conformance claim.

### PNG encoder compression foundation

Added tools/codecs/zlib with a source/archive/toolchain/artifact-pinned zlib
1.2.12 compression-only Wasm recipe, original row-stream ABI and test-only native
oracle. The module has no imports and fixed 8 MiB linear memory. Sixty-six
level/row-size combinations match the same pinned native source byte-for-byte
and independently inflate to their original inputs. An initial comparison with
host Node compression differed; the explicit native row-stream oracle avoids
using that unpinned compressor as a compatibility reference. Public codec/API,
PNG framing/filtering/Adam7, trusted handle validation, resource ownership,
Workers checks and FFmpeg PNG output comparison remain to implement. This wave
changes no capability status or compatibility contract; it is build foundation,
not a PNG encoder completion claim.

The PNG compression foundation now includes an internal TypeScript row adapter.
It accepts a trusted build-pinned WebAssembly.Module (no runtime byte compilation),
rejects imported host functions, checks ABI/fixed memory, bounds pointers/rows and
output chunks, and reserves/releases linear memory plus one current output chunk.
The caller must account for loaded modules, input rows and retained output chunks;
ABI/import checks are not provenance checks for untrusted arbitrary modules.

Six unit assertions include all 66 native compressed-stream hashes through this
adapter, independent decompression, ownership, consumer return, source exceptions,
foreign imports, cancellation, oversized rows and budget refusal. A licensed,
pinned base64 test fixture supports clean-checkout lifecycle tests. The offline
build driver verifies the official archive and every extracted file, the clean
emsdk checkout/version, local build inputs and final artifact identity; its
isolated-cache rebuild reproduces the pinned Wasm hash. `npm run check` passed
all four type configurations, declaration generation, lint, package boundaries,
and 2,970 unit tests in 265 files (11 platform cases not applicable). No capability
or contract status is promoted: PNG framing/filtering/Adam7 encoding, public
integration, Workers execution and FFmpeg PNG-output comparisons remain open.

### PNG encoder API and Workers verification

Added public encodePng, covering ten encoder wire formats (plus gray8 alias),
positive padded strides, exact owned bigint clocks, six prediction methods,
Adam7, compression default/clipping, palette alpha, dpi/dpm, sample aspect and
significant-bit headers. Header order, predictor cost/ties and byte packing follow
the pinned pngenc.c with LGPL provenance recorded. Compression uses the existing
fixed 8 MiB separately licensed zlib-only Wasm module supplied by the runtime.
Unknown frame metadata and resource excess fail explicitly. The bounded encoder
currently permits filtered rows up to 1 MiB; that is an implementation limit to
remove, not a permanent scope exclusion. Temporary payload leases do not certify
total heap/native retention or account for caller-retained returned packets.

The existing auxiliary CLI oracle lacked rawvideo decoding and could not accept
encoder test input. It was preserved; a third independent encoder reference adds
that decoder, with reviewed configuration/artifact/SDK/zlib/OS provenance in
compat/png-encoder-reference-pins.json. Both previous auxiliary profiles and the
canonical reference are unchanged. Linux encoder Native provenance remains open.

Node and R2/workerd each match 1,674 complete Native PNG byte streams: 1,584
format/size/prediction/compression/interlace/palette combinations and 90 physical,
aspect, significance/default/clipping cases. The R2 path statically imports
CompiledWasm, uses bounded 4096-byte reads/writes, commits one output and checks
staging cleanup. Six fault controls cover memory/packet budgets, cancellation,
write failure and changed/same-content input generations without publication.
Twelve encoder unit assertions cover all ten formats, padded input ownership,
exact clocks, independent decode roundtrips, preflight and cleanup. Six prior
compression foundation assertions are now registered alongside the encoder wave.

All preceding 1,608 contract objects remain unchanged; 64 additions total 1,672.
Capability counts remain 225 partial / 2,274 unimplemented / zero certified. The
canonical feature manifest has no enabled PNG encoder ID; no absent ID is added.
Existing PNG decoder and CRC/default/copy CLI regressions passed against their
own preserved auxiliary profiles. Final npm run check passed all four TypeScript
configurations, declarations, lint, package boundaries and 2,982 unit tests in
266 files; 11 existing platform cases were not applicable. git diff --check passed.
Scoped source/result/reference receipts are under .build/png-encode. Earlier full
reports certify their own frozen sources, not this later implementation.

PNG command encoding, complete registry integration, APNG, color/ICC/EXIF/text
metadata, negative-stride frames, general malformed Native diagnostics, Linux
oracle provenance and measured production memory/CPU/R2 limits remain open.
The project remains incomplete against the full detailed development design.

### PNG command encoder connection

Connected createMediaBackend({png:{module}}) to declared rawvideo and PNG
image2pipe inputs, with PNG image2pipe/raw/framecrc output. The trusted compiled
module is captured at backend creation; missing module and insufficient resident
budget fail before I/O. Positive-stride frames, frame limits, one video map,
bitexact mux headers and the encoder's prediction/compression/density/aspect/
significance/codec flags use the existing transactional output-group lifecycle.
Display aspect is reduced to sample aspect using dimensions. Typed raw size and
pixel aliases use existing Native precedence; decoder-rate overrides remain
explicitly unsupported in this path.

Native comparisons exposed missing monob color expansion and codec option
resolution differences. Visible packed bits now expand into eight gray/RGB/
alpha/planar targets; monochrome output conversion and YUV expansion remain
unsupported. Forty-eight additional canonical Native raw outputs cover three
sizes and scalar/default arithmetic. Private PNG AVOptions now model Native
AVDictionary swap/remove/append replacement, signed same-key flag appending,
stream filtering and canonical-key replacement before validating final values.
Tests retain overridden invalid values and the cross-key reordering case rather
than deleting them. Initial failing logs remain under .build/png-encode.

Each Node and R2/workerd path matches 572 complete encoder commands: 360 raw
inputs, 40 PNG-to-PNG inputs, 90 header/default/clipping cases, 70 pixel-format
negotiation cases, nine private dictionary sequences and three raw/output aliases.
Six R2 fault controls cover cancellation, write failure, input generation change/
same-content replacement, missing module and resident budget. They commit no
output and leave no staging objects. Five new unit assertions cover option
resolution, pre-I/O refusal, captured module configuration, requested-frame reads
and visible monochrome expansion with padded strides.

All preceding 1,672 contract objects remain unchanged; 67 additions total 1,739.
No capability status is promoted: 225 partial / 2,274 unimplemented / zero
certified. The complete preceding PNG decode/copy CLI matrix passes 98 regression
assertions (2,904 Native commands per Node/R2 path plus existing R2 fault controls).
Final npm run check passed four TypeScript configurations, declaration generation,
lint, package boundaries and 2,987 unit tests in 267 files; 11 existing platform
cases were not applicable. git diff --check passed. Scoped source, reference,
contract-prefix and result receipts are under .build/png-encode-cli; earlier full
reports remain evidence for their own frozen sources only.

This does not complete the detailed design: default/general encoder negotiation,
complete timing/filter/multi-stream behavior, dynamic decode formats, APNG and
color/ICC/EXIF/text metadata, Linux PNG oracle provenance and measured production
memory/CPU/R2 limits remain open. Current positive decimal/integer option scopes
and row/payload limits are implementation limits, not permanent exclusions.

### Additional PNG default input negotiation and packing

PNG command encoding now selects RGB24/RGBA for twenty-two additional declared
raw input formats: ordinary BGR/alpha permutations, unused-byte RGB layouts,
555/565/444, planar RGB, supported YUV/semiplanar families and systematic byte
formats. Existing inverse and packed-RGB arithmetic is reused. Raw conversion
geometry/state preflight now runs before opening virtual files, preserving the
existing explicit aarch64 aligned NV12/NV21 diagnostic instead of introducing
an implicit scalar fallback.

Added input descriptors for four unused-byte RGB layouts and four systematic
byte formats. Unused storage never supplies alpha. Systematic input follows
Native swscale destination-word arithmetic; high rgb4_byte/bgr4_byte indices
exposed carry differences from avutil/BMP palette packing. The corrected code
preserves those bytes across destinations, including alpha. Per-pixel temporary
objects were removed; fixed channel shifts are resolved once per conversion.
Source/copyright provenance is recorded in packages/swscale/NOTICE. Generic
conversion into these formats, systematic gray/YUV conversion and unused-byte
RGB-to-YUV remain incomplete rather than silently reinterpreted.

Node and R2 each compare 260 complete PNG outputs across three sizes, scalar/
default arithmetic and Adam7/sequential output. Four additional cases per runtime
are retained diagnostic refusals, not successful Native comparisons. The existing
historical instability evidence is not attributed to a new auxiliary binary as
a fresh measurement. Two universal R2 assertions verify the declared arithmetic
profile refuses before virtual files are opened. Two hundred forty canonical
Native raw outputs cover eight input packings and RGB/alpha/planar destinations,
plus gray for unused-byte RGB. R2 additionally matches 112 complete raw commands
through the ordinary rawvideo backend. Three unit assertions cover default format
selection, padded owned storage, opaque alpha and high-index carry. Initial
mismatch and corrected-run logs remain under .build/png-negotiation.

The eight input packing formats were absent from implementation-progress despite
existing wire layouts; their new conversion/command evidence now marks them
partial. Existing monob support was likewise annotated only at codec level and
is now explicitly partial with its already registered Native/API/Workers tests.
Capability counts are 234 partial / 2,265 unimplemented / zero certified, with the
same 2,499 reference IDs. No absent encoder ID or full conformance claim is added.
All preceding 1,739 contract objects remain unchanged; 65 additions total 1,804.

The new scoped run passes 65 assertions, and the preceding PNG encoder command
matrix passes 54 regression assertions (572 complete Native commands per Node/R2
path plus its existing fault controls). Final npm run check passed four type
configurations, declaration generation, lint, boundaries and 2,990 unit tests in
268 files; 11 existing platform cases were not applicable. git diff --check passed.
Scoped source/reference/prefix/result receipts are under .build/png-negotiation.
The earlier complete-suite reports remain tied to their own frozen sources.

Further high-depth/default negotiation, complete time/filter/multi-stream
behavior, dynamic decode formats, APNG, color/ICC/EXIF/text metadata, Linux PNG
oracle provenance and measured production heap/CPU/R2 limits remain open. The
full detailed development design is still the objective and is not complete.

### Systematic palettes to gray/YUV and direct gray PNG

Extended rgb8/bgr8/rgb4_byte/bgr4_byte input conversion to gray, yuv444p,
yuv422p, yuv420p, yuva420p, nv12 and nv21. Native's systematic RGB entries are
used before RGB destination-word wrapping; palette Y/U/V rounds/clips to eight
bits before full-width chroma filtering. The existing pal8 state/filter/range
machinery is reused with its exact state preflight. YUV alpha is opaque even
where a high index carries into alpha in an RGB destination word. No per-pixel
objects or full palette/frame intermediates are introduced. Source/provenance
is retained in packages/swscale/NOTICE; see systematic-yuv.md.

Two hundred twenty-four direct canonical Native raw outputs cover four sources,
seven targets, four odd/even sizes, padded input and scalar/default arithmetic,
including every byte index. Node and R2 each match 448 complete raw/framecrc
commands against the canonical reference. Sixteen R2 cancellation/write/changed-
and same-content input-generation controls publish no output or staging residue.
Three unit assertions cover unclipped palette luma, owned planes/exact clocks,
opaque YUV alpha, independent state/frame budgets, cancellation and storage.
The earlier unit assertion that gray was unsupported now verifies the Native
positive result; refusal to convert into systematic packing remains covered.

Direct systematic-to-gray conversion also feeds PNG image2pipe/framecrc without
substituting a wrapped RGB intermediate. Node and R2 each match 64 complete PNG
commands against the preserved auxiliary encoder oracle. These PNG comparisons
remain Darwin arm64 scoped; canonical raw comparisons use this host's reviewed
reference. Combined new scoped results pass 114 assertions, including the three
existing PNG negotiation unit assertions. Prior RGB/padding/PNG defaults pass
62 additional regressions; the retained inverse-profile diagnostics are unchanged.

All preceding 1,804 contract objects remain unchanged; 111 additions total 1,915.
Capability counts remain 234 partial / 2,265 unimplemented / zero certified.
Final npm run check passed four TypeScript configurations, declarations, lint,
package boundaries and 2,993 unit tests in 269 files; 11 existing platform cases
were not applicable. git diff --check passed. Scoped source/reference/contract/
result receipts are under .build/systematic-yuv. Previous complete-suite reports
remain evidence for their own frozen sources only.

This does not complete systematic output quantization, alternate matrix/range
configuration, general scaling/filter compatibility, remaining codec/container/
protocol breadth, production resource certification or the full detailed design.
The complete original objective remains active.

### Unused-byte RGB input to YUV

Enabled rgb0/bgr0/0rgb/0bgr input conversion to yuv444p, yuv422p, yuv420p,
yuva420p, nv12 and nv21 after verifying the existing four-byte RGB descriptors
and generic fixed-point path against Native. No palette quantization or bgr24
shortcut is substituted. Ignored storage bytes never affect color or alpha;
YUVA output supplies 255. Existing bounded chroma state, source stride, frame
budgets, cancellation, owned planes and exact copied clocks apply unchanged.
See padded-yuv.md. Generic output packing and alternate matrix/range remain open.

The API matches 192 complete canonical Native raw outputs across four sources,
six targets, four sizes and scalar/default arithmetic. Node and R2 each match
384 complete raw/framecrc commands. Sixteen R2 cancellation, write failure,
changed- and same-content generation controls commit no output or staging residue.
Two unit assertions sweep unused byte values across an image, preserve YUV and
opaque alpha, check ownership/clocks and enforce state/frame/cancellation bounds.
The earlier unit refusal of padded RGB-to-YUV now asserts support, with full
Native evidence rather than retaining an obsolete unsupported-feature expectation.

The new run passes 93 assertions, including the three existing PNG negotiation
unit assertions. Prior padded RGB, systematic YUV and gray-PNG behavior passes
112 separate regressions. All preceding 1,915 contract objects remain unchanged;
90 additions total 2,005. Capability counts remain 234 partial / 2,265 unimplemented
/ zero certified. Final npm run check passed four TypeScript configurations,
declarations, lint, package boundaries and 2,995 unit tests in 270 files; 11
existing platform cases were not applicable. git diff --check passed. Scoped
source/reference/contract/result receipts are under .build/padded-yuv. Earlier
complete-suite reports remain tied to their own frozen sources.

The full detailed design remains incomplete, including remaining conversions,
scaling/filter breadth, codec/container/protocol breadth, distributed semantics
and measured production resource/compatibility certification. No permanent
feature exclusion or complete-project claim is introduced by this scope.

### Monochrome input to same-size YUV

Connected monob input to YUV444/YUV422/YUV420/YUVA420/NV12/NV21. Initial Native
comparisons rejected ordinary gray full-to-limited mapping: monoblack2Y's internal
white endpoint produces visible luma 255 and black produces 0. The conversion now
preserves those endpoints, neutral chroma 128 and opaque alpha with no chroma
state. Visible bit positions, positive row padding, owned planes/exact clocks,
frame/storage guards and cancellation reuse the established converter machinery.
Source/copyright provenance is in packages/swscale/NOTICE; see monob-yuv.md.

The canonical reference matches 144 direct complete raw outputs and 288 complete
raw/framecrc commands per Node/R2 runtime across six targets, four sizes,
scalar/default arithmetic and black/white/mixed patterns. Four R2 cancellation,
write and changed/same-content generation controls publish no output or staging
residue. Three unit assertions cover endpoints, neutral chroma/opaque alpha,
unused tail bits and row padding, zero state, ownership/clocks and preflight.
The failed ordinary-gray run is retained under .build/monob-yuv.

Grayscale depth-one PNG input also matches 96 complete raw/framecrc commands per
Node/R2 runtime against the preserved auxiliary PNG CLI oracle, including Adam7
and nonzero unused bits. That oracle remains Darwin arm64 scoped. Indexed-palette
or transparency-driven decode formats are separate scopes. No explicit or hidden
Native process dependency is introduced in the media runtime.

The new scoped run passes 37 assertions; previous monob gray/RGB and padded YUV
behavior passes 75 regressions. All preceding 2,005 contract objects remain
unchanged; 37 additions total 2,042. Capability counts remain 234 partial / 2,265
unimplemented / zero certified. Final npm run check passed four TypeScript
configurations, declarations, lint, boundaries and 2,998 unit tests in 271 files;
11 existing platform cases were not applicable. git diff --check passed. Scoped
source/reference/prefix/result receipts are under .build/monob-yuv. Earlier full
reports continue to certify only their own frozen sources.

Monochrome output quantization, scaling and general range/matrix handling,
remaining codecs/containers/protocols, distributed semantics and measured
production resource/conformance certification remain open against the full design.

### White-zero monochrome input layout and conversions

Added monow to tight pixel layouts and raw frame decoding/encoding. Rows are
ceil(width/8), zero bits mean white and one bits mean black. Visible input bits
invert into fourteen gray/RGB/alpha/planar/semiplanar targets through the existing
same-size monochrome model. YUV luma remains 0/255, chroma neutral and alpha
opaque. Identity raw encoding preserves complete row bytes and unused tail bits;
conversion ignores nonvisible bits and padded row storage. No monochrome output
quantizer, scaling algorithm or default PNG negotiation is silently introduced.
See monow.md and the retained input.c monowhite2Y provenance in swscale/NOTICE.

Canonical Native comparisons match 336 complete direct outputs and 720 complete
raw/framecrc commands per Node/R2 path, including four sizes, scalar/default
profiles, black/white/mixed patterns and identity bytes. Four R2 cancellation,
write and changed/same-content generation controls publish no output or staging
residue. Four units cover layout/raw ownership/exact bigint clocks, bit polarity,
endpoint luma/chroma/alpha, padded/tail-bit invariance and budget/storage/abort
preflight. The new scoped run passes 52 assertions and preceding monob gray/RGB/
YUV behavior passes 33 regressions.

All preceding 2,042 contract objects remain unchanged; 52 additions total 2,094.
Monow is now explicitly partial, yielding 235 partial / 2,264 unimplemented /
zero certified capabilities across the same 2,499 reference IDs. Final npm run
check passed four type configurations, declarations, lint, boundaries and 3,002
unit tests in 272 files; 11 existing platform cases were not applicable.
git diff --check passed. Scoped source/reference/prefix/result receipts are under
.build/monow; earlier full-suite reports remain tied to their frozen sources.

General monochrome output quantization, default PNG negotiation, PBM/container
support, scaling/filter/range breadth, other codecs/protocols/distributed behavior
and measured production certification remain incomplete against the full design.

### PBM single-image codecs and binary packet stream

Added bounded P1/P4 decode and P4 encode APIs with owned monow pixels, exact
bigint/rational clocks and visible packed-row handling. Incremental header parsing
adapts pinned Native token/comment/numeric-prefix behavior, including the single
final delimiter and CRLF raster boundary. Tight concatenated P4 streams use
bounded range reads and frame/packet/header limits. PBM CLI routing, ASCII stream
packetization, general PNM and malformed-input recovery remain unimplemented;
see pbm.md and avcodec/NOTICE-PBM for scope and source provenance.

Canonical Native comparisons match 48 codec outputs per Node and workerd/R2
runtime, four complete Node framecrc streams and one complete R2 stream-copy
output. Six R2 fault controls publish no output or staging residue. Five units
cover parsing, ownership/clocks, storage/budgets, bounded reads and termination.
The scoped run passes 23 assertions; preceding monow behavior passes 52 regression
assertions. Full npm run check passes four type configurations, declarations,
lint, package boundaries and 3,007 unit tests in 273 files; 11 existing platform
cases are not applicable. Earlier failed development runs remain under .build/pbm.

All preceding 2,094 contract objects are preserved; 23 additions total 2,117.
PBM codec/decoder/encoder entries are partial, yielding 238 partial and 2,261
unimplemented capabilities, with zero certified, across the same 2,499 reference
IDs. Scoped source, reference, contract-prefix and result receipts are under
.build/pbm. Previous full reports remain tied to their own frozen source trees.
General codec/container/filter/protocol breadth, CLI integration, distributed
semantics and measured production resource/conformance certification remain
incomplete against the full design; this addition does not establish completion.

### PBM CLI decoding, copy and encoding

Connected explicitly declared P4 image2pipe input to monow/gray/RGB/YUV raw
output, framecrc, P4 re-encoding and packet copy. Declared monow raw input also
encodes P4. The new avformat backend retains exact rational packet clocks,
bounded read/write sizes, frame-limit termination, preflight and transactional
output cleanup; no Node/native/Wasm runtime dependency is introduced. See pbm.md
for invocation and the remaining API/CLI distinction (P1 is still API-only).

The scoped run passes 42 assertions. Canonical Native output matches 600 complete
commands per Node and workerd/R2 runtime: 480 conversion commands, 96 encoding
commands and 24 copy commands. These cover 15 targets, four dimensions, two
rates, scalar/default conversion, raw/image2pipe/framecrc outputs, bitexact
headers and frame limits including zero. Four R2 cancellation/write/input-change/
same-content-replacement controls leave no output or staging residue. Four units
check unsupported/budget preflight, stopping reads at a frame limit, late
truncation/dimension changes and surfaced cleanup failure. Initial test-harness
count/selection/type errors are retained under .build/pbm-cli; corrected runs
pass. Existing PBM API/stream and PNG CLI paths pass 91 regression assertions.

All prior 2,117 contract objects are preserved; 42 additions total 2,159. The
capability count remains 238 partial / 2,261 unimplemented / zero certified.
Full npm run check passes four type configurations, declarations, lint,
boundaries and 3,011 unit tests in 274 files; 11 existing platform cases are not
applicable. git diff --check passes. Scoped source/reference/result/contract
receipts are under .build/pbm-cli; earlier full reports certify their frozen
sources only. P1 packetization, automatic detection, monochrome output
quantization, timing/filter breadth, other codecs/protocols/distributed behavior
and measured production certification remain incomplete against the full design.

### ASCII PBM and mixed P1/P4 CLI packetization

Extended PBM packetization to P1 ASCII and mixed P1/P4 streams. Following pinned
pnm_parser.c, ASCII packets end at the next P outside comments or at EOF,
including trailing whitespace and unterminated final comments. Binary frames
retain exact header-derived extents. ASCII scanning uses bounded blocks (at most
4 KiB/read budget), constant scanner state, bounded lookahead and packet-budget
checks, then rereads the accepted packet through the same generation-checked
handle. It does not infer boundaries from pixel count or resynchronize damaged
headers. See pbm.md and containers/NOTICE-PBM for scope and adapted provenance.

Canonical Native output matches 912 complete commands per Node and workerd/R2
runtime: 720 conversions across 15 targets and 192 copy/P4 encoding commands.
Cases include four dimensions, scalar/default arithmetic, raw/framecrc output,
frame limits, ASCII-comment P markers, EOF comments and mixed binary marker
bytes. Four R2 failure controls publish no output or staging residue. Six units
cover exact packet bytes/clocks, mixed boundaries, exact-budget lookahead,
consumer termination, scan budgets/cancellation/errors and long-comment block
I/O counts. The scoped run passes 42 assertions; existing binary/API/CLI behavior
passes 48 regressions. The initial one-byte raster scan exceeded R2 test timing;
block scanning resolves that cost and has an explicit read-count regression.
The initial harness count error and timeout logs remain under .build/pbm-ascii.

Contracts total 2,201 after 42 additions. One prior unit contract retains its ID
but updates its name: valid ASCII is now accepted, so its obsolete refusal is
replaced by ASCII packet-budget overflow; truncation and binary/count guards
remain. All other 2,158 prior objects are preserved exactly. The explicit
migration and source/reference/result receipts are under .build/pbm-ascii.
Capability counts remain 238 partial / 2,261 unimplemented / zero certified.
Full npm run check passes four type configurations, declarations, lint,
boundaries and 3,017 unit tests in 275 files; 11 existing platform cases are not
applicable. git diff --check passes. Earlier full-suite reports remain tied to
their own frozen source trees. Implicit detection, other PNM formats, monochrome
output quantization, timing/filter breadth, other codecs/protocols/distributed
semantics and measured production certification remain open against the design.

### Explicit pbm_pipe and conservative PBM magic detection

Added explicit pbm_pipe input with default PBM decoder and bounded implicit
P1/P4 recognition following img2dec.c's CR/LF/comment-or-digit magic rule.
Automatic routing retains the exact reader opened by the common input probe,
including captured size/read capability, rather than reopening after detection.
Probe cancellation detaches from an uncooperative provider and observes late
failure. R2 input generation changes during detection are rejected. See pbm.md
and avformat/NOTICE-PBM for the source, bounds and unsupported score/extension
competition. Explicit conflicting codecs/raw parameters fail before I/O.

The scoped run passes 46 assertions: six units, 17 Native Node groups and 23
local workerd/R2 groups. Complete Native output matches 551 commands per runtime
across 15 output targets, four dimensions, automatic/explicit selection, P1/P4/
mixed streams, raw/framecrc outputs, P4 encoding/copy and seven declared header
styles. Six R2 failure controls include changed and same-content replacement
between initial probing and signature reads; none publishes output or staging
residue. Existing PBM, WAV and MP4 paths pass 59 regression assertions.

Initial CRLF fixtures exposed Native parser recovery of an extra trailing byte.
The exact valid stream fixtures now exclude that byte; the recovery difference
is explicitly tracked in compat/known-differences/pbm-parser-recovery.json and
its failing comparison log remains under .build/pbm-probe. General recovery and
EOF/error policy still require implementation, rather than a conformance claim.
One lint expression was corrected before the final checks.

All preceding 2,201 contract objects are unchanged; 46 additions total 2,247.
pbm_pipe is partial, yielding 239 partial / 2,260 unimplemented / zero certified
capabilities. Full npm run check passes four type configurations, declarations,
lint, boundaries and 3,023 unit tests in 276 files; 11 existing platform cases
are not applicable. git diff --check passes. Scoped source/reference/result/
contract receipts are under .build/pbm-probe; prior full reports continue to
certify only their frozen sources. Broader parser/codec/container/filter/protocol,
distributed and measured production conformance work remains against the design.

### Optional Native PBM parser recovery and EOF packet API

Added parserMode native to openPbmStream, preserving strict mode as the default
and current CLI behavior. The new mode adapts pinned pnm_parse/ff_combine_frame:
semantic 4096-byte demux chunks, retry windows, buffered prefix/overread, ASCII
continuation, binary remaining-byte state and repeated EOF drains. Physical range
read sizes do not change packet boundaries. Recovery preserves invalid prefixes
or short EOF tails when Native does; it does not simply remove junk. Other PNM
types remain explicitly unsupported. See pbm.md and containers/NOTICE-PBM.

Seventy scoped malformed/boundary inputs match complete Native copied bytes and
framecrc packet timestamp/duration/size/checksum records across three Node read
profiles (1/17/4096 bytes) and local workerd/R2. That is 420 Native command outputs
for Node and 140 for R2. Five units cover prefix/tail preservation, truncated EOF
flush versus strict refusal, budgets/ownership, overread drains, cancellation and
bad reads. Six R2 fault controls publish no output or staging residue. Fifteen
new assertions pass; 61 existing strict/API/CLI/detection regressions pass.
Initial testing distinguished ffprobe from the required ffmpeg copy frontend;
the oracle was corrected to actual copy/framecrc commands. A missing repeated
EOF drain was then fixed. All development logs remain under .build/pbm-recovery.

All preceding 2,247 contracts are preserved; 15 additions total 2,262. Counts
remain 239 partial / 2,260 unimplemented / zero certified. Full npm run check
passes four type configurations, declarations, lint, boundaries and 3,028 unit
tests in 277 files; 11 existing platform cases are not applicable. git diff
--check passes. Scoped source/reference/result/prefix receipts are under
.build/pbm-recovery; earlier full reports certify only their frozen sources.

The CLI recovery difference remains open: this parser API emits malformed packets
that require separate decode-error, diagnostics, exit-status and publication
policies before CLI integration. General PNM recovery, other codecs/containers/
filters/protocols, distributed behavior and measured production conformance also
remain incomplete against the full design. No complete-project claim is made.

### Native parser recovery for CLI PBM packet copy

CLI PBM packet copy now uses Native parser retry/overread/EOF behavior. It
preserves malformed packet prefixes and short EOF tails rather than deleting
junk, and supports buffered suffix drops and truncated copy packets. Empty input
returns 234; rawvideo copy without known dimensions returns 234 before output
creation. Image2pipe/framecrc retain the Native unknown-dimension behavior.
Decode/encoding paths remain strict until their error and timestamp semantics
are integrated; no invalid packet is silently treated as decoded pixels.

Added current parser dimensions to native-mode stream metadata. Copy stream-info
analysis replays the same accepted reader with default 5 MB/5 s limits and
already-read semantic-block lookahead, retaining no prefix packet queue. Output
then replays packets with output frame limits. Source replacement between passes
is detected by R2. Copy budget reservation accounts for parser/overread working
buffers and semantic input blocks. See pbm.md and avformat/NOTICE-PBM for scope,
source and remaining general stream-info limitations.

Complete output and status match 262 Native Node commands and 259 workerd/R2
commands: 73 malformed/empty/EOF inputs across three muxers, 40 time/block metadata
cases and three 5 MB boundary cases on Node. Four R2 failure controls leave no
output or staging residue. Three new units cover metadata/tails/one reader,
unknown-dimension raw mux refusal and cleanup failure. Twelve new assertions
pass; 57 parser/API/CLI regressions pass. Native dimension-missing and empty-input
failures were incorporated rather than removing those comparisons. Development
logs remain under .build/pbm-copy-recovery.

Contracts total 2,274 after 12 additions. One previous copy unit retains its ID
but now permits bounded Native metadata reads while keeping exact output-frame
assertions; its migration is recorded and all other 2,261 objects are unchanged.
Counts remain 239 partial / 2,260 unimplemented / zero certified. Full npm run
check passes four type configurations, declarations, lint, boundaries and 3,031
unit tests in 278 files; 11 existing platform cases are not applicable. git diff
--check passes. Scoped source/reference/result/contract receipts are under
.build/pbm-copy-recovery. Earlier full reports remain tied to frozen sources.

CLI decode/encoding error-rate/xerror policy, dropped-frame timestamps, exact
diagnostics and failure-publication semantics remain open, along with broader
codec/container/filter/protocol, distributed and measured production conformance
requirements. The known-difference entry distinguishes completed copy recovery
from incomplete decode recovery; the full compatibility objective is unchanged.

### Native PBM decode/re-encode recovery, synchronization and partial results

Connected Native parser mode to PBM decoding and P4 re-encoding, sharing bounded
stream-info replay with packet copy. Codec-invalid packets produce recoverable
warnings by default, while budget/read/cancel/unsupported failures remain hard
errors. Framecrc preserves packet PTS gaps. Raw/image2pipe use the established
Native VSCFR synchronizer for prior/current-frame copies and EOF history.
Default float32 error-rate > float32(2/3) returns 69; xerror returns 183 and
noxerror follows command order. Configurable error-rate overrides are still open.

Deterministic codec failures after initialization can seal a valid output prefix
and return it through ExecResult.outputs with a nonzero status. Early xerror
before a valid frame produces no initialized output. Source/write/cancellation/
cleanup failure aborts publication; a final accepted-source generation fence
also detects replacement after media prefetch. See pbm.md, avformat/NOTICE-PBM
and the updated known-difference record for scope, provenance and remaining
long-input queue, changing-dimension and diagnostic limitations.

Complete output/status matches 852 Native commands per Node and workerd/R2
runtime: 14 malformed/gap patterns, raw/P4 encoders, three muxers, xerror/default
policy, four frame limits and a conversion extension across 15 targets/two rates/
scalar-default arithmetic. Decoder warning-category counts use Native repeat+error
to disable repeated-log suppression; exact Native log rendering is not certified.
Four R2 faults publish nothing. Five new units cover warnings/gaps, float32 rate
boundaries, early/late partial publication, toggle order and source/write/cancel
fences. The scoped run passes 67 assertions; preceding parser/copy/CLI behavior
passes 90 regressions. Initial warning-count comparisons exposed Native log
coalescing and were normalized with its repeat flag; development logs remain.

Contracts total 2,341 after 67 additions. One truncation-refusal unit retains its
ID but now checks Native warning recovery and preflight refusal of unsupported
dimension changes; all other 2,273 prior objects are unchanged. Counts remain
239 partial / 2,260 unimplemented / zero certified. Full npm run check passes
four type configurations, declarations, lint, boundaries and 3,036 unit tests in
279 files; 11 existing platform cases are not applicable. git diff --check
passes. Scoped source/reference/result/migration receipts are under
.build/pbm-decode-recovery. Older full reports remain tied to frozen sources.

General asynchronous decoder/filter lookahead under frame limits, changing decode
dimensions, error-rate options, full PNM/codec/container/filter/protocol breadth,
distributed behavior and measured production conformance remain incomplete
against the full design. These scoped results do not certify project completion.

### Configurable Native float32 PBM decoder error rate

Added global max_error_rate classification and validation before input I/O,
including implicit inputs. PBM decoding uses the final valid float32 value;
each earlier occurrence is still validated. Copy validates but does not apply
a decoder threshold. Raw-input PBM encoding reports sealed output/status 69
when a negative threshold rejects its zero-error rate. Bounded parse_number/
av_strtod grammar includes special values, libc-profile hex/NaN syntax, SI/
binary/byte/dB suffixes and empty/whitespace behavior, with explicit 256-character
and NUL guards. Other backends continue to reject unsupported error policies.
See pbm.md and avformat/NOTICE-PBM for source and compatibility boundaries.

Complete output/status matches 900 Native commands per Node and workerd/R2
runtime over 44 values and xerror/copy/raw-encoder scope. A new test-only scalar
kernel links the pinned avutil archive and verifies more than 290 conversions
for acceptance and float32 bits (NaN classification, not payload bits). Source,
compiler, executable and reference-library hashes are recorded. Four units check
global positions, grammar/rounding, invalid-before-I/O and overwrite/publication.
The scoped run passes 95 assertions. All 80 selected decoder/copy regressions
pass after the diagnostic-count correction below. Initial NaN-payload differences
were fixed using the selected libc profile; development logs are retained.

Revalidation found that an earlier limited-output warning-count assertion was
not a deterministic Native contract. The same pinned zero-frame command emitted
four or six warnings under concurrent execution, always with identical empty
bytes and status zero. The 120-run evidence is retained under .build/pbm-error-rate.
Twenty-eight previous scope objects were explicitly corrected: unlimited-output
warning counts remain exact comparisons and every output/status assertion stays.
Their IDs/names and all other 2,313 prior objects are unchanged. This scheduling
issue can occur for short input as well as long input; the known difference now
records that boundary. No global queue/log conformance is claimed.

Contracts total 2,436 after 95 additions and 28 recorded scope corrections.
Capability counts remain 239 partial / 2,260 unimplemented / zero certified.
Full npm run check passes four type configurations, declarations, lint,
boundaries and 3,040 unit tests in 280 files; 11 existing platform cases are not
applicable. Final lint after the Native-test correction and git diff --check pass.
Scoped source/reference/kernel/result/migration receipts are under
.build/pbm-error-rate. Earlier full reports certify only their frozen sources.

General Native queue/limited-output error-count behavior, changing dimensions,
other PNM/backends/codecs/containers/filters/protocols, distributed semantics and
measured production conformance remain incomplete against the full design.

### Packed monochrome bicubic resize and changing-size PBM decode output

Extended the bounded component scaler to packed monow/monob input and fourteen
gray/RGB/YUV output targets. It retains Native's 16383 monochrome white level,
14-bit horizontal filtering/shift-13 stage and default range/output arithmetic;
it does not quantize into gray8 first. Neutral chroma, opaque alpha, shared axes/
row workspaces, padding/tail exclusion, owned planes and exact copied clocks
reuse existing resize machinery. See monochrome-resize.md and swscale/NOTICE.

PBM decode byte-format output now binds encoder/filter dimensions to the first
actual frame and resizes subsequent P1/P4 frames into that geometry. Copy keeps
its distinct stream-info dimension model. Packed monow/P4 output quantization
and explicit PBM filter commands remain unsupported; default packed-output
changing-size refusal is retained. Native packet timing, recovery/synchronization,
error-rate handling and final generation fences remain in place.

Complete Native comparisons match 336 direct API outputs and 1,008 full CLI
commands per Node and workerd/R2 runtime. The API matrix covers two polarities,
six geometries, scalar/default arithmetic and fourteen targets; the CLI matrix
covers four mixed P1/P4 size sequences, three muxers and one/two/unrestricted
frame limits. Six API and four CLI R2 fault controls leave no output or staging
residue. Three units cover endpoints, chroma/alpha, padding/tail invariance,
ownership/clocks/metadata and budget/storage/cancellation preflight. The new run
passes 69 assertions; 76 existing decoder and substantial gray/RGB/YUV/fused-scale
regression assertions pass. Initial syntax, range-model, polarity-fixture and
readonly-test issues were corrected; development logs are under .build/mono-resize.

All prior 2,436 contracts are unchanged; 69 additions total 2,505. Counts remain
239 partial / 2,260 unimplemented / zero certified. Full npm run check passes
four type configurations, declarations, lint, boundaries and 3,043 unit tests in
281 files; 11 existing platform cases are not applicable. git diff --check
passes. Scoped source/reference/result/prefix receipts are under .build/mono-resize;
canonical/PNG auxiliary/float-kernel artifacts are preserved. Older full reports
remain tied to frozen sources.

Packed monochrome output quantization, general color profiles, explicit PBM
filters, Native queue/log scheduling, other codec/container/filter/protocol and
distributed breadth, and measured production resource/conformance certification
remain incomplete against the unchanged full design objective.

### Default packed monochrome output and PBM quantization

Implemented default ordered-dither monow/monob output from sixteen gray/RGB/YUV/
monochrome layouts in conversion and bicubic resizing, raw CLI output and PBM
encoding. Changing-size P1/P4 decoded streams now also produce packed output and
P4 re-encoding. Native fixed-point writer selection, scalar/default padding and
legacy planar paired-row tails are modeled, including non-visible output bits.
See monochrome-output.md and swscale/NOTICE for layout/profile boundaries.

The new scoped run passes 84 assertions: complete Native bytes/status match 640
API outputs and 984 CLI commands per Node and workerd/R2 runtime. Six API and
four CLI fault controls prevent publication after cancellation, write failure,
source changes or exhausted budgets. Selected existing monochrome/PBM/conversion
regressions pass 85 assertions. Four new unit tests cover tails, ownership, exact
clocks, canonical wire layout and resource/storage/cancellation rejection.

Six prior contract objects explicitly migrate newly supported predicates and
packed-dimension behavior; the unsupported raw-input preflight now uses gray16be
instead of gray. All other 2,499 prior objects remain unchanged. Adding 84
contracts totals 2,589. Capability counts remain 239 partial / 2,260 unimplemented
and zero certified. Full npm run check passes four type configurations,
declarations, lint, package boundaries and 3,047 unit tests in 282 files; 11
existing platform cases are not applicable. Scoped results, six migrations and
source/reference receipts are under .build/mono-output. Earlier full reports
remain tied to their frozen sources.

Custom dither/error diffusion, general matrix/range profiles, additional source
layouts, explicit PBM filters, Native queue/log scheduling, the remaining
codec/container/filter/protocol and distributed breadth, and measured production
resource/conformance certification remain incomplete against the full design.

### Explicit static PBM video filter execution

Connected the existing bounded linear video compiler to PBM decoding and
raw-input PBM encoding, including packed monochrome format negotiation. Decoded
input dimension changes reconstruct the graph with the first output geometry as
an encoder constraint. Plan frame/state/intermediate bounds are checked before
output and on reconfiguration. Raw-input encoding now fences even a fully
buffered source generation before publication. See pbm.md for current scope.

The new run passes 42 assertions and compares complete bytes/status for 736
Native commands per Node and workerd/R2 runtime: 480 decode commands across eight
static chains, 160 raw PBM encoding commands and 96 changing-size commands.
Eight fault commands exercise cancellation, write failures and source changes in
both decode and raw encoding. Four units cover syntax/copy/resource preflight,
packed flip/transpose boundaries, exact clocks/ownership and format negotiation.

Native horizontal-flip format rules now exclude bitstreams and packed unequal
chroma layouts. An automatic mono hflip can select bgr4_byte; that output path
remains explicitly unsupported, while format=gray,hflip is compared as its own
Native command. Full unit validation passes 3,051 tests in 283 files with 11
existing platform cases not applicable, plus four type configurations,
declarations, lint and package boundary checks.

Four prior test contracts explicitly migrate supported-null preflight, packed
shuffle format expectations, newly executable five-path mono output and the
format-observation marker (vflip replaces the incorrect every-format hflip
assumption). Every Native byte/format comparison remains. The other 2,585 prior
objects are unchanged; 42 additions total 2,631 contracts. Capability counts
remain 239 partial / 2,260 unimplemented / zero certified. Scoped reports and
source/reference/migration receipts are under .build/pbm-filters; older full
reports remain tied to frozen sources.

Automatic four-bit output, actor/temporal PBM graphs, custom dither/general color
profiles, other codec/container/filter/protocol and distributed breadth, and
measured production conformance remain incomplete against the full design.

Final selected regressions pass 105 assertions, including all 2,601 existing
Native format-selection cases, the updated five-path packed-output comparisons,
raw monochrome CLI and PBM decoder recovery on Node/R2. Initial unit/test-marker
failures are retained in the development logs; corrected final reports are
separate. git diff --check passes. Canonical/PNG auxiliary/zlib/native-float
reference artifacts are preserved by the scoped receipt audit.

### Default byte-stored four/eight-bit color output and stateful diffusion

Implemented rgb4_byte/bgr4_byte/rgb8/bgr8 output from sixteen source layouts in
conversion and default bicubic resizing. The fused kernel retains Q6 RGB and
14-bit monochrome input, gray range stages, chroma pairing, one/two/general
vertical writers, signed matrix arithmetic, default ED and Bayer/table paths.
Systematic low-color inputs now convert/resize to packed monochrome, and
low-color identity owns visible bytes/clocks/metadata. See low-color-output.md
and swscale/NOTICE for sources, arithmetic and compatibility boundaries.

Added bounded opaque PixelDitherState and sequential resize contexts. Native's
final-row diffusion errors survive subsequent frames; source/output geometry,
format and arithmetic changes replace the state. Linear/frame/replay/actor/timed
converters retain independent contexts, replay bounds include replicated dither
rows and raw CLI output retains its command context. PBM graph reconfiguration
tracks the current input geometry instead of reviving an earlier plan. Automatic
mono hflip now uses Native's chosen bgr4_byte intermediate without substitution.

The new run passes 98 assertions. Complete Native comparisons match 868 API
command outputs (876 output frames) and 1,152 CLI commands per Node and
workerd/R2 runtime. API coverage includes sixteen source layouts, four low-color
targets, six resize geometries, scalar/default arithmetic, four systematic input
layouts to packed output and multi-frame state retention. CLI coverage includes
1,024 three-frame raw commands, 96 PBM/raw-PBM hflip commands and 32 changing-PBM
commands. Six API and four CLI fault controls prevent publication. Four units
check ownership/clocks, state authenticity/bounds, resource rejection, geometry
reset and gray8 alias behavior. Initial fixture imports, zero-weight padded RGB
reads and an unused context binding were corrected; development logs remain.

Selected regressions pass 79 assertions, including all 2,601 Native format picks
and five execution paths' byte comparisons. New output support changes the pick
matrix to 878 executable/1,723 refused cases and the five-path matrix to 25
matched/27 refusal checks. Five old contracts explicitly migrate those counts,
independent shuffle-layout expectations, the new PBM hflip stage and the rgba
low-color support predicate; all comparison assertions remain. The other 2,626
prior objects are unchanged. Adding 98 contracts totals 2,729. Capability counts
remain 239 partial / 2,260 unimplemented / zero certified.

Full npm run check passes four type configurations, declarations, lint,
package boundaries and 3,055 unit tests in 284 files, with 11 existing platform
cases not applicable. git diff --check passes. Scoped source/reference/result/
migration receipts live under .build/low-color; canonical/PNG auxiliary/zlib/
native-float artifacts are preserved. Earlier full reports remain frozen-source
reports. Custom dithering, restartable ED state, general color profiles, nibble
packing, additional input-resize paths, remaining codec/container/filter/protocol
and distributed breadth, and measured production conformance remain incomplete
against the full design objective.

### Frame-boundary low-color dither state checkpoints

Added a canonical versioned state codec and configuration binding for explicit
PixelDitherState instances. Complete-frame snapshots preserve three signed32
error rows, fixed zero sentinels and uint64 completed-frame count. Restore checks
byte/state limits, exact canonical metadata, implementation/configuration,
optional expected position, checksum and sentinels before exposing owned state.
Snapshot locking prevents reentrant mutation; restore owns its input copy. Busy,
failed, disposed and uninitialized states cannot be snapshotted, and an
interrupted render poisons the state. See dither-checkpoints.md for integration,
byte layout, budget ownership and the outer execution-envelope requirement.

The new scoped run passes 50 assertions. Complete Native comparison covers 260
four-frame commands and 780 continuation variants per Node and workerd/R2 runtime,
with restoration after frame 1/2/3. Sixteen source layouts, four targets, two
geometries and scalar/selected-host arithmetic cover default ED/Bayer. Four extra
saturated-white cases expose residuals above 255, retained as signed32 rather
than incorrectly restricted to a byte. Exact clocks and canonical state ownership
are checked. A disposed Worker is replaced with a fresh instance using only
persisted R2 state; Core envelopes bind job/input/graph/implementation, frame
position and content-addressed state/raw-prefix references. Both prefix length
and SHA-256 are checked before continuation; final generation fences guard output.

Twelve R2 fault cases reject identity, prefix-size/content, state-digest/checksum,
configuration, position, budget, cancellation, writer and input generation
failures with no output/staging residue. Six units cover canonical/wide signed32
state, ownership, configuration/version/counter/field/checksum/sentinel rejection,
budgets, cancellation, poisoning and reentrant mutation. Initial fixture
persistence options and typed-buffer inference were corrected; development logs
remain. Selected previous low-color API/CLI/R2 regressions pass all 98 assertions.

All prior 2,729 contract objects remain unchanged; 50 additions total 2,779.
Capability counts remain 239 partial / 2,260 unimplemented / zero certified.
Full npm run check passes four type configurations, declarations, lint, package
boundaries and 3,061 unit tests in 285 files; 11 existing platform cases are not
applicable. Final typecheck and changed-test lint also pass after strengthening
prefix/canonical tests. git diff --check passes. Scoped source/reference/result
receipts are under .build/dither-checkpoint; canonical/PNG auxiliary/zlib/native-
float artifacts remain pinned. Older full reports certify their frozen sources.

The component codec does not export a running CLI/graph's private contexts.
Automatic graph/context checkpoint integration, complete stateful-node metadata,
general transactional distributed video orchestration, other codec/container/
filter/protocol breadth and measured production conformance remain incomplete
against the unchanged full design objective.

### Complete fixed linear video plan and resize-context checkpoints

Connected state snapshots to PixelResizeContext and VideoFilterPlan. Fixed linear
plans expose checkpointable/statefulStages/frames, snapshot every independent
low-color stage, bind the exact graph/source/options/arithmetic/configuration,
and atomically restore only into fresh plans. Stateless chains carry only their
position. Busy/failed/disposed guards and reentrant locks protect frame boundaries;
partial execution failure poisons the plan. A saved prior boundary can resume
correctly after a component has already advanced during a failed frame. Timed
planning now reports statefulRegistration, including automatic converters, and
marks explicit low-color scales in original-node statefulNodes.

Native comparison exposed two existing multi-stage numeric gaps: transpose's
query must include the full non-paletted/non-bitstream equal-subsampling list,
and full-range gray must reach the low-color matrix directly. Added four
systematic inputs to the fused low-color palette-YUV ingress and applied Native
RGB/monochrome/palette range overrides. Numeric state implementation v2 rejects
v1 blobs after this correction; structural wire version remains 1. See
linear-video-checkpoints.md, dither-checkpoints.md and the package notices.

The new scoped run passes 59 assertions. Complete Native comparison matches 280
four-frame commands and 840 continuation variants per Node and workerd/R2 runtime:
twenty sources, seven chains, 9x9 source geometry and scalar/selected-host
arithmetic. Cases include two low-color stages, automatic monochrome intermediates,
stateless processing and fresh-worker persisted-R2 handoff. Core job/input/graph/
implementation envelopes, content-addressed state/prefix objects, exact clocks
and final generation fences are exercised. Thirteen fault cases reject identity,
prefix size/content, state digest/checksum, graph/numeric profile/position,
budgets, cancellation, write and source-generation failures without publication
or staging residue. Six units cover full-plan/context ownership, graph/configuration
binding, atomic/canonical restore, failure/reentrancy and stateful-node metadata.

Selected previous low-color/checkpoint/CLI/R2 and Native format-selection
regressions pass 147 assertions. One old rejection contract explicitly migrates
the gray range-mismatch fixture and adds v1-implementation refusal; all its prior
rejection checks remain. The other 2,778 prior objects are unchanged. Adding 59
contracts totals 2,838. Capability counts remain 239 partial / 2,260 unimplemented
/ zero certified. Full npm run check passes four type configurations,
declarations, lint, package boundaries and 3,067 unit tests in 286 files; 11
existing platform cases are not applicable. Final type/changed-test checks and
git diff --check pass. The final complete checkpoint matrix and focused six-unit
run include the strengthened partial-execution failure assertion.

Initial range/query mismatches, a pseudo-node metadata type guard and a constant
binding lint issue were corrected; development logs remain under
.build/linear-checkpoint. Scoped source/reference/result/migration receipts
preserve canonical/PNG auxiliary/zlib/native-float artifacts. Older full reports
remain tied to frozen sources. General automatic CLI/Workflow orchestration,
nonlinear/temporal graph state export, complete color profiles, remaining codec/
container/filter/protocol breadth and measured production conformance remain
incomplete against the unchanged full design objective.

### Bounded video pipeline through the checkpoint runner and actual Workflows

Added create/inspect/validateVideoCheckpointPipeline in avformat: finite complete
raw frames, fixed linear checkpointable graph, rawvideo/PBM encoding and
raw/image2pipe/framecrc chunks. The media component has no Cloudflare imports.
Preflight bounds complete-frame payloads, intermediate/state memory, ranged
reads, unit output, complete serialized state and at most 256 revisions before
input I/O. New scalar snapshot bounds on dither/linear plans include maximum
counter/checksum header spelling. Existing numeric implementation remains v2;
this wave does not change the pixel arithmetic or prior state wire encoding.

The canonical owned pipeline snapshot binds immutable config, input size,
received frames, output bytes, unit count, completion and nested filter state.
Restore checks derived counters and journal head before source I/O and adopts a
fresh graph atomically. Busy/foreign/disposed/failed states are refused; an
interrupted unit poisons its state. The input adapter must fence the pinned
version on every range read; the component also probes unit boundaries. Terminal
validation deliberately reads only committed state, allowing finalization replay
after the original input is deleted. See video-checkpoint-pipeline.md for API,
limits, registry integration and the outer envelope/integrity requirement.

The new scoped run passes 32 assertions: eight units, 23 Node differential cases
and one actual-workerd Workflow integration case with multiple jobs. The Node
matrix compares 984 complete five-frame Native commands across twenty source
layouts, seven chains, three output formats and scalar/selected-host arithmetic,
including PBM encoding from three layouts with bitexact/frame-rate variations.
Every command continues with unitFrames 1/2/3 and restores after every unit:
2,952 complete continuation runs. Actual Workflows compare ten Native outputs,
retain SQLite/R2/Workflow storage across full runtime replacement, replay an
identical descriptor after an injected lost commit acknowledgement, refuse a
stale owner, collect orphan attempts, verify committed state/outputs and preserve
no-clobber destinations. Terminal publication/reassembly still match after input
deletion. Two more jobs refuse input replacement/cancellation after a committed
prefix without publishing; two refuse incomplete input/state budgets before any
checkpoint objects. Local persisted Workflow reactivation uses explicit
pause/resume after restart, as in the audio test; production automatic wake-up is
not claimed. One fixture optional-property type error was corrected.

All 2,838 prior contract objects remain unchanged; 32 additions total 2,870.
Capability counts stay 239 partial / 2,260 unimplemented / zero certified.
Selected previous dither/linear checkpoints, Node/R2 and actual audio Workflow
regressions pass 66 assertions. Full npm run check passes all four type configs,
declarations, lint, package boundaries and 3,075 unit tests in 287 files; 11
existing platform cases remain not applicable. Scoped evidence/source receipts
are under .build/video-pipeline. Canonical/auxiliary PNG/zlib/native-float reference
artifacts remain unchanged and pinned. Older full reports cover frozen sources.

General resumable FFmpeg.exec command planning, compressed video input/encoding,
nonlinear/temporal state export, multi-WorkUnit planning for larger jobs, remaining
codec/container/filter/protocol breadth and measured production resource and
compatibility evidence remain incomplete against the unchanged full objective.

### Scoped CLI command planning into resumable video execution

Added planVideoCheckpointCommand and planParsedVideoCheckpointCommand. They reuse
the ordinary backend's stream matching, raw demux typed-dictionary precedence,
output option resolution, size/rate parsing and numeric profile checks. The
owned result binds normalized paths, overwrite policy, canonical component config
and static bounds without source reads or output writes. Supported fixed single
rawvideo commands now lower to the existing raw/PBM checkpoint pipeline. Optional
output sizing uses the existing graph negotiation's scaler registration order
and is included in both pipeline and nested graph identity; snapshots without
that optional field retain their prior encoding and remain valid.

The planner validates component limits/filter length before graph compilation.
Commands requiring unsupported time ranges/frame limits, streamcopy, output
synchronization, separate inferred encoder cadence, complex/temporal graph state
or multiple files fail explicitly before execution. Forced input decoder clocks
use the shared resolver. Input/output path binding and overwrite policy are
verified by the Workflow fixture when translating argv into the normal spec.
See video-checkpoint-command.md for the public API, supported scope and binding
requirements. This does not replace every FFmpeg.exec backend with a resumable
implementation.

The new scoped run passes 30 assertions: five units, 24 Node differential cases
and one actual Workflow integration case with seven jobs. Complete Native
comparison covers 1,294 commands/restored runs: 1,200 rawvideo commands from twenty
sources, ten option/graph variants, scalar/selected-host arithmetic and three
muxers; 90 PBM commands from three source layouts, including omitted target/filter
negotiation; four explicit decoder clocks including rational and high/low rates.
Every unit is serialized, disposed and restored. Typed input precedence, unmatched
output options, aliases, defaults, repeated sizing, bitexact and frame-rate
variants are compared. Seven argv-planned actual Workflow jobs produce Native
bytes; fifteen commits persist across a full runtime replacement, and -y replaces
a pre-existing destination. Unsupported synchronization and mismatched path
bindings are rejected before starting a Workflow. Local restarted instances use
explicit pause/resume reactivation, not a claimed production automatic wake-up.

Initial fixtures incorrectly rewrote an input pixel format, treated a valid
virtual directory-like path as statically invalid, and expected an unreduced
frame-rate spelling; they were corrected using actual parser/reference behavior.
A tuple inference type error was also corrected. Prior pipeline, linear state and
Native negotiation regressions pass 41 assertions. Full npm run check passes
all four type configurations, declarations, lint, package boundaries and 3,080
unit tests in 288 files; 11 platform cases remain not applicable. Final focused
type/lint checks cover the final source. All 2,870 prior contract objects remain
unchanged; 30 additions total 2,900. Capability counts remain 239 partial / 2,260
unimplemented / zero certified. Scoped source/results/reference receipts are in
.build/video-command; canonical/PNG auxiliary/zlib/native-float artifacts remain
pinned, and older reports remain tied to their frozen source revisions.

Broad CLI checkpoint orchestration, compressed video input/encoding, temporal and
nonlinear state export, larger multi-WorkUnit planning, remaining codec/container/
filter/protocol coverage and measured production runtime/conformance remain
incomplete against the unchanged complete EdgeFFmpeg objective.

### Time selection with complete filter preroll in checkpointed video

Connected input/output -ss/-t/-to, frame limits and shared timestamp flags to the
existing rawvideo time-range model. Canonical optional timeline config binds the
physical input window, graph frame count, discarded output prefix, output origin
and input-trim negotiation hint. Journal inputPosition counts graph frames within
that window; plan.outputFrames separately counts emitted packets. Unit limits
include discarded frames, so seeking never hides an unbounded preroll in one
unit. Timeline fields, source bounds, timestamp overflow and derived state/output
positions are validated before exposing restored state.

Native comparison showed a real history bug in ordinary executeRawVideo: output
seeking skipped the frames that should already have passed through stateful
scalers. Both the resumable component and the ordinary encoded rawvideo path now
process that prefix before discarding its packets. Input seeking instead resets
filter state after input trim. Streamcopy behavior is unchanged. The framecrc
size model includes output origins and decimal-width boundaries.

Finite inputs can select empty output. A zero-frame graph window commits one
terminal revision with an explicitly empty nested state; it does not invent an
initialized dither codec. Other windows must still contain strict real graph
state, including windows that processed only discarded frames. Empty raw and
header-only framecrc output finalize and replay normally. Timeline wire snapshots
use raw-video-pipeline-timeline-v1; configurations without a timeline retain the
old implementation path. Numeric dither stays v2. The test registry code identity
advances to video-checkpoint-pipeline-v2. See video-checkpoint-time.md for API,
position/clock semantics, bindings and limits.

The scoped run passes 50 assertions. Complete Native comparison covers 4,800
checkpointed/restored commands on Node: twenty raw and three PBM source layouts,
twenty-five time selections, scalar/selected-host arithmetic, three muxers and
extra fractional/high rates (30000/1001, 7/3, 1000) on three layouts. Every unit
serializes/disposes/restores. Both ordinary Node and workerd/R2 CLI paths match
756 full Native commands, including automatic conversion and output sizing;
four R2 faults publish nothing or retain staging objects. Five units exercise
preroll/physical seek, immutable canonical timelines, source/identity bounds,
empty snapshots and wide CRC byte counters.

Fourteen actual Workflow jobs match Native output. A complete runtime replacement
occurs after a discarded frame is committed with zero output bytes; resumed
state retains both scaler histories. Other jobs cover empty raw/CRC/PBM output,
seek/duration/stop/frame limits, copyts, forced clocks and wide timestamps.
Publication replay still works after each completed input is deleted. Another
job rejects source replacement during preroll without advancing the committed
prefix or publishing output. Local restarted instances use explicit pause/resume
reactivation; production automatic wake-up remains unproven.

Previous checkpoint/pipeline/CLI, broad signed/raw timing/probe, and low-color CLI
regressions pass 143 assertions (62 + 35 + 46). Full npm run check passes four
type configurations, declarations, lint, package boundaries and 3,085 unit tests
in 289 files; 11 existing platform cases remain not applicable. Final focused
type/lint checks and git diff --check pass. One prior command rejection contract
explicitly migrates now-supported time/frame selections to positive frame-count
assertions, retaining all remaining unsupported-operation checks. The other
2,899 prior objects are unchanged; 50 additions total 2,950. Capability counts
stay 239 partial / 2,260 unimplemented / zero certified. Scoped evidence/source/
migration receipts are under .build/video-time. Canonical/auxiliary PNG/zlib/
native-float reference artifacts remain pinned; older reports cover frozen
sources. The initial old rejection assertion is retained in the smoke log and
resolved by the documented feature migration.

Separate inferred encoder cadence, compressed video input/encoding, temporal or
nonlinear state export, broad automatic CLI/multi-WorkUnit orchestration,
remaining codec/container/filter/protocol coverage and measured production
resource/conformance evidence remain incomplete against the full objective.

### Encoder synchronization decision-state checkpoints

Exported createVideoEncoderSync and its SyncFrame/SyncRun/mode types, adding
bounded checkpoint/atomic fresh restore with a versioned caller payload codec.
The snapshot includes the last received immutable payload (even when dropped),
converted duration, three previous-copy history entries, next PTS, emitted/input
counters, dropped status and EOF closure. Configuration binds exact target clock,
mode, start offset, duplication policy and codec id. Canonical signed/uint64
fields, impossible state/counter combinations, payload length/checksum and wire
budgets are checked before decoding. An oversized input is rejected before
copying even when maxCheckpointBytes is looser than the structural bound.

Serialization and restore hold a reentrancy lock around callbacks, own wire data,
and can be retried after read-only failure. Interrupted push/finish poisons the
live decision state; it cannot be saved after partial mutation. Closed/fresh/empty
and all-dropped snapshots retain their proper behavior. Dispose drops the held
reference without invalidating a caller's returned payloads. Codec decoding must
independently bound decoded allocations and cannot persist external resources.
videoEncoderSyncCheckpointBytes exposes a conservative complete wire bound.
The default numeric algorithm remains unchanged; pathological clock/budget and
counter exhaustion are refused in supported signed64 domains.

A development-only oracle extracts the three timing functions verbatim from the
pinned FFmpeg Git object, preserves its license notice and links pinned libavutil.
Source/functions/library/binary/compiler/reference provenance is recorded. The
adapter models compressed fg_output_frame selections with zero flags; it does
not certify keyframe propagation or diagnostic counters. See NOTICE-VIDEO-SYNC
and encoder-sync-checkpoints.md for the protocol, ownership and integration
boundaries. No Native executable is imported by production media code.

The scoped run passes 27 assertions: six units, four kernel differential cases,
one complete-file differential case, four workerd/R2 kernel cases and twelve R2
fault controls. There are 1,776 Native kernel sequences and 7,320 restored
boundaries per Node and workerd/R2 runtime: all four modes, fixed/fractional/
millisecond clocks, changing source clocks, backward/repeated/negative PTS,
variable duration/start offsets, excessive-duplication skips and compressed
million-copy runs. Node restores after each push and EOF; R2 persists every
prefix, then replaces the whole runtime and restores each stored boundary.
Complete retained payload bytes, output selection, timestamps, duration, counters
and dropped state are checked. Another 64 complete Native rawvideo/framecrc
files match after per-frame restoration. R2 faults refuse identity, prefix size/
content, state digest/checksum, mode/configuration, positions, budgets,
cancellation, writer failure and changed/replaced input with zero publication
and staging residue.

Existing encoder synchronization, actual complex-output clocks and PBM recovery
regressions pass 69 assertions. Full npm run check passes four type configs,
declarations, lint, package boundaries and 3,091 unit tests in 290 files; 11
platform cases remain not applicable. An initial unused test import was removed;
final focused type/lint and git diff --check pass. All 2,950 prior contract objects
remain unchanged; 27 additions total 2,977. Capability counts remain 239 partial /
2,260 unimplemented / zero certified. Scoped source/results/reference and Native
kernel provenance are under .build/encoder-sync-checkpoint. Canonical/auxiliary
PNG/zlib/native-float artifacts remain unchanged; older reports retain their
frozen-source scope.

The component captures timing decisions, not a complete encoder, muxer, graph or
pending run queue. An owner must commit returned runs with the state, or persist
a partially drained run's payload/count/cursor separately. Automatic output-sync
integration into the existing checkpoint pipeline/CLI, compressed and temporal
codec/filter state, remaining feature breadth and measured production runtime/
resource/conformance evidence remain incomplete against the full objective.

### Synchronized video checkpoint pipeline

Connected output rate/max-rate/mode/encoder-clock planning to a bounded raw/PBM
checkpoint pipeline. Producer progress and drained output progress are separate:
a unit can emit a pending duplicate without reading another input frame. Saved
state includes the producer graph, encoder synchronization decisions, unread
encoded packets and compressed pending runs with independent cursors. Output
limits cap source work during preflight; private producer chunk capacity is
independent of the bounded published chunk. Snapshot validation is pure and
terminal publication replay survives deletion of the original source. Ordinary
unsynchronized pipeline wire paths remain unchanged. See video-sync-pipeline.md.

The scoped combined run passes 130 assertions: 36 new and 94 regressions. New
coverage includes 2,898 complete Native files with restoration after every unit,
six ownership/budget/corruption controls, eighteen Native-identical actual
Workflow jobs and two further replacement/cancellation jobs. The main Workflow
emits fifty one-packet units, replaces the complete runtime with a duplicate
pending, replays a lost acknowledgement and rejects a stale owner. Local
persisted Workflows require explicit pause/resume reactivation after restart;
production automatic wake-up is not established. Three old regression groups
initially exceeded the default five-second test allowance under concurrent load;
the combined rerun passed with two workers and a sixty-second group allowance.
Native child process deadlines and comparison assertions were retained.

Full npm run check passes type checks, declarations, lint, package boundaries
and 3,097 unit tests in 291 files; eleven existing platform cases are not
applicable. Final focused lint and type checks pass. Three existing command
contracts explicitly migrate newly supported synchronization behavior while
retaining contradictory-option and unsupported-operation controls. The other
2,974 prior contracts are unchanged; 36 additions total 3,013. Capability counts
remain 239 partial / 2,260 unimplemented / zero certified. Scoped receipts,
source hashes and immutable reference verification are under
.build/video-sync-pipeline. Historical full reports retain their frozen scope.

This supplies resumable synchronized command planning and the registered
Workflow example. General FFmpeg.exec backend replacement, compressed/temporal/
nonlinear state export, broad multi-WorkUnit orchestration, remaining feature
coverage and measured production resource/conformance evidence remain open.

### Ordinary rawvideo output synchronization

The ordinary FFmpeg.exec/createMediaBackend rawvideo encode path now accepts
output rate/max-rate/mode/encoder-clock selections and inferred cadence, using
the shared timing decisions. It filters at source cadence with output-seek
preroll, applies output frame limits after duplication and drains compressed
runs under mux backpressure. A final source generation fence runs before
publication, including after a limited last copy; filter and timing state are
released on completion or failure. Streamcopy keeps its separate policy. See
video-sync-cli.md for supported outputs, ownership and resource limits.

The combined scoped run passes 64 assertions, including 38 new and 26 existing
regressions. New comparison evidence covers 1,754 complete Native files on Node
and 420 on workerd/R2. Long source input and a 2,000-copy output stream without a
256-revision journal; six R2 fault controls retain zero publication/staging
residue. The final-copy controls reject changes after the last source packet
was read. An initial test expansion accidentally requested three formats outside
the established source-layout set; it was corrected to use that canonical set,
without changing implementation support claims or prior tests.

The new inferred-cadence case also checks that encoded source timestamps are not
mistaken for encoder-clock timestamps. All 3,013 prior contract objects remain
unchanged; 38 additions total 3,051. Capability counts stay 239 partial / 2,260
unimplemented / zero certified. Receipts are scoped to .build/video-sync-cli;
the previous pipeline receipt describes its earlier source snapshot. Remaining
codec/backend and temporal graph integration, multi-WorkUnit orchestration,
feature coverage and production conformance are still incomplete.

Final npm run check passes four type configurations, declaration generation,
lint, package boundaries and 3,097 unit tests in 291 files, with eleven existing
platform cases not applicable. git diff --check and pinned reference/oracle/
auxiliary-codec artifact audits pass. This is scoped evidence, not a fresh
project-wide differential/FATE/production certification.

### Ordinary synchronized PBM encoding

Rawvideo-to-PBM encoding now shares the ordinary streaming timing adapter.
Output rate/max-rate/mode/encoder clocks, input/output time selection, copyts and
frame limits use source-cadence filtering and post-synchronization output limits.
The timed mux labels PBM framecrc correctly and counts complete encoded packets,
including P4 headers. Explicit rawvideo decoder selection and forced input
clocks are accepted by the shared frontend. A final generation fence refuses
late replacement before publication. Legacy PBM-source recovery/copy and raw
error-policy paths retain their separately documented scope. See pbm-sync-cli.md.

The combined scoped run passes 141 assertions: 40 new and 101 existing
regressions. The new Node matrix matches 2,666 complete Native files, including
twenty source layouts, three output muxers, scalar/host arithmetic, extra source
clocks, inferred/forced clocks, long input, a large duplicate run and empty
output. Actual workerd/R2 compares 630 Native files plus six publication fault
controls. An initial inferred-cadence comparison exposed that requests without
explicit rate selections were still dispatched to the old raw PBM branch;
normal raw encoding now uses the shared path and the comparison passes.

Full npm run check passes four type configurations, declarations, lint, package
boundaries and 3,097 unit tests in 291 files; eleven existing platform cases
remain not applicable. Final focused lint/type and git diff --check pass.
All 3,051 previous contract objects remain unchanged; forty additions total
3,091. Capability counts remain 239 partial / 2,260 unimplemented / zero
certified. Scoped reference/source/result evidence is under .build/pbm-sync-cli;
previous receipts retain their frozen-source scope. Canonical and auxiliary
reference/oracle artifacts are unchanged.

PBM-source timing options, temporal/nonlinear and compressed state export,
broader codec/container/protocol coverage, general multi-WorkUnit orchestration
and measured production resource/conformance evidence remain incomplete.

### PBM-source output synchronization

PBM image2pipe/pbm_pipe decoding now resolves output rate, maximum rate,
synchronization mode and encoder clock using the shared helpers. It preserves
the recovering parser, metadata probe, decoder-error counters, read-ahead limits
and final source generation fence. Output copies drain bounded retained encoded
payloads, and framecrc normalizes duration in the selected clock. All-invalid
input falls back to the source header clock before encoder initialization.
Filter/resize/sync contexts are disposed on every exit and superseded filter
plans are released after a replacement is constructed. See pbm-input-sync.md.

Scoped verification passes 189 assertions: 37 new and 152 old recovery/error-rate
regressions. There are 1,776 complete Native file/status comparisons each on Node
and actual workerd/R2, spanning six targets, twelve policies, three muxers,
scalar/host arithmetic, four extra input clocks and damaged/gapped/truncated/
all-invalid streams. Decoder-error counts are compared in the established
unlimited-read cases. Six R2 fault controls retain zero output and staging
residue, including source replacement after buffered reads. The new option
control refuses contradictory clocks before I/O. The first all-invalid CRC
comparison exposed a header-clock mismatch; the Native fallback is now applied
and the same comparison passes.

Full npm run check passes four type configurations, declarations, lint, package
boundaries and 3,098 unit tests in 292 files; eleven existing platform cases are
not applicable. Final focused type/lint and git diff --check pass. All 3,091
prior contract objects remain unchanged; 37 additions total 3,128. Capability
counts remain 239 partial / 2,260 unimplemented / zero certified. Scoped source,
results and pinned artifact audits live under .build/pbm-input-sync; older
receipts retain their frozen-source scope.

PBM-source time trimming, decoder-rate overrides and timestamp flags, streamcopy
synchronization, temporal/nonlinear and compressed state export, general
multi-WorkUnit orchestration and production conformance remain incomplete.

### PBM-source output time selection

Output ss/t/to now composes the recovering PBM decoder with source-cadence filter
preroll, source-tick start/first-selected-frame duration and independent encoder
offset/deadline/copy limits. Time parsing preserves t-over-to precedence and
rejects invalid ranges before I/O. Headers are written lazily: when seeking
removes every valid frame or xerror occurs before selection, Native's input-clock
fallback is retained. Reachable initialization still uses the requested clock
for zero-frame/zero-duration limits. Existing bounded read-ahead/error counters,
source fencing and transactional cleanup are preserved. See pbm-output-time.md.

The scoped combined run passes 220 assertions: 31 new and 189 previous output
sync/recovery/error-rate controls. Complete Native comparisons cover 1,590 files
and exit statuses per Node and actual workerd/R2, including three output targets,
fifteen selections, three muxers, scalar/host arithmetic and four extra source
clocks. Damaged/gapped/all-invalid/truncated streams, xerror, two scaler histories
and six R2 publication faults are covered. The initial run exposed eager-header
clock mismatches after seek-beyond-EOF or early xerror; deferred initialization
fixes those comparisons without relaxing byte/status/error-count assertions.

Full npm run check passes four type configurations, declarations, lint, package
boundaries and 3,099 unit tests in 293 files; eleven platform cases remain not
applicable. Final focused lint and git diff --check pass. All 3,128 prior
contract objects remain unchanged; 31 additions total 3,159. Capability counts
remain 239 partial / 2,260 unimplemented / zero certified. Scoped source/result/
pinned artifact audits are under .build/pbm-output-time; earlier receipts retain
their frozen-source scope.

PBM-source input-side selection, decoder-rate overrides, global timestamp flags
and streamcopy timing remain incomplete, as do temporal/nonlinear and compressed
state export, broader feature coverage, general multi-WorkUnit orchestration and
production resource/conformance evidence.

### PBM-source input duration

Input t/to now applies a source-tick/first-valid-frame duration before user
filters for PBM image2pipe and pbm_pipe. Zero and sub-tick rounded durations
preserve Native's disabled input-filter condition, separately from the exact
output deadline. Negotiation records the inserted trim, and frames past the
input boundary do not advance user scaler histories. Output seek preroll, copy
limits, recovering read-ahead/error accounting, final generation checks and
transactional cleanup compose with that input selection. See
pbm-input-duration.md.

The scoped combined run passes 251 assertions: 31 new and 220 prior output-time,
synchronization, recovery and error-rate controls. There are 4,200 complete Native
file/status comparisons each on Node and actual workerd/R2, covering both
formats, three targets, ten input durations, three output selections, scalar/
host arithmetic, three muxers and four extra clocks. Damaged/gapped/truncated/
all-invalid streams and xerror are included. Six publication fault controls use
a one-frame input duration; invalid durations are rejected before I/O.

Native input ss behavior is characterized in twenty-four separate file/pipe,
format, signed-position and copyts cases. It differs materially between the two
demuxers and transports. Those observations are saved with reference/input hashes
under .build/pbm-input-time, explicitly marked unimplemented; the API still
refuses input ss rather than claiming a frame-drop approximation is equivalent.

Full npm run check passes four type configurations, declarations, lint, package
boundaries and 3,100 unit tests in 294 files; eleven existing platform cases are
not applicable. Focused lint and git diff --check pass. All 3,159 prior contract
objects remain unchanged; 31 additions total 3,190. Capability counts stay
239 partial / 2,260 unimplemented / zero certified. Scoped source/results/pinned
reference audits live under .build/pbm-input-time; older receipts retain their
frozen-source scope.

PBM input seeking, decoder-rate overrides, global timestamp flags and streamcopy
timing remain incomplete, alongside broader codec/container/filter/protocol
coverage, temporal/nonlinear/compressed checkpoint state, general multi-WorkUnit
orchestration and measured production resource/conformance evidence.

The cumulative source also passes 315 existing regression tests in 16
differential/Workers files, with no failures or skips. The isolated harness
redirects both package and relative imports to the same candidate modules.

Wide and YA8 input now converts/resizes to packed monow/monob. Node and actual
workerd each match 880 complete canonical Native outputs, including packed
tail bits; ten units cover ownership and resource guards. This finite
current-host scope does not complete changing-format PNG or production
conformance. See [wide monochrome](wide-monochrome.md).

Byte/mono/wide-gray and byte RGB/palette input now converts/resizes to
16-bit gray/YA output. Node and actual workerd each match 2,464 complete
canonical Native outputs; 29 units cover storage, clocks, guards and aliases.
Wide RGB destinations and full changing-format PNG integration remain open.
See [sixteen-bit gray output](gray-wide-output.md).

Sixteen byte/mono/palette/wide layouts now convert/resize to RGB48BE/RGBA64BE.
Node and actual workerd each match 2,816 complete canonical Native outputs;
33 units cover owned storage and resource/clock/alias guards. Complete PNG
changing-format integration and broader conformance remain unfinished.
See [sixteen-bit RGB output](wide-rgb-output.md).

PNG now reconfigures bounded linear plans when decoded format or geometry changes,
keeps first output dimensions/format and renews per-stage state, including the
input trim duration origin. Node and R2 each compare 30,375 complete Native
commands across all 225 wire pairs, plus 2,835 filter/time/seek commands.
540 real CLI comparisons, 120 R2 failures after reconfiguration and four
resource/cleanup units supplement this current-host scope. Fresh Linux and
production conformance remain pending. See [PNG reconfiguration](png-dynamic.md).

## FFV1 lossless codec (8-bit subset)

The codec package now encodes and decodes FFV1 versions 0-3 for 8-bit
yuv420p, yuv422p, yuv444p, yuva420p, gray and packed RGB32 (bgr0/bgra), with
Golomb-Rice and both range-coder state tables, context models 0/1, slices and
slice CRCs. Extradata and every packet byte match the pinned Native reference
across 18 option profiles, and Native-produced Matroska streams decode to the
same rawvideo/framemd5 output. Declared rawvideo input reaches `-c:v ffv1`
through framecrc or raw bitstream output; Matroska/AVI/NUT muxing and demuxing,
version 4, high bit depths and two-pass remain unimplemented and are refused.
See [FFV1](ffv1.md).
