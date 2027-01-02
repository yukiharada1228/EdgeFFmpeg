export interface Option { name: string; value: string | null }
export interface FileContext { url: string; options: Option[] }
export interface ParsedCommand { global: Option[]; inputs: FileContext[]; outputs: FileContext[] }
const globals = new Map<string, boolean>([["-filter_complex_threads", true], ["-filter_threads", true], ["-max_error_rate", true], ["-noxerror", false], ["-xerror", false], ["-copyts", false], ["-nocopyts", false], ["-start_at_zero", false], ["-nostart_at_zero", false], ["-filter_complex", true], ["-lavfi", true], ["-hide_banner", false], ["-y", false], ["-n", false], ["-loglevel", true], ["-v", true], ["-cpuflags", true]]);
const flags = new Set(["-bitexact", "-an", "-vn", "-sn", "-dn", "-noautorotate", "-autorotate"]);
const values = new Set(["-sws_flags", "-dialnorm", "-dsur_mode", "-center_mixlev", "-surround_mixlev", "-stereo_rematrixing", "-channel_coupling", "-cpl_start_band", "-mixing_level", "-room_type", "-per_frame_metadata", "-copyright", "-original", "-dmix_mode", "-ltrt_cmixlev", "-ltrt_surmixlev", "-loro_cmixlev", "-loro_surmixlev", "-dsurex_mode", "-dheadphone_mode", "-ad_conv_type", "-cutoff", "-audio_service_type", "-drc_scale", "-apply_phase_inv", "-default_delay", "-min_delay", "-max_gif_delay", "-ignore_loop", "-trans_color", "-threads", "-idct", "-q", "-qscale", "-qmin", "-qmax", "-huffman", "-force_duplicated_matrix", "-dct", "-quant_deadzone", "-ildctcmp", "-bf", "-g", "-intra_vlc", "-alternate_scan", "-non_linear_quant", "-mpeg_quant", "-data_partitioning", "-obmc", "-mb_info", "-ps", "-trellis", "-mbd", "-maxrate", "-minrate", "-bufsize", "-pass", "-profile", "-level", "-sc_threshold", "-motion_est", "-strict", "-chroma_sample_location", "-thread_type", "-color_trc", "-color_primaries", "-colorspace", "-color_range", "-pred", "-compression_level", "-lpc_type", "-prediction_order_method", "-min_prediction_order", "-max_prediction_order", "-ch_mode", "-exact_rice_parameters", "-multi_dim_quant", "-lpc_passes", "-dpi", "-compression_algo", "-rle", "-dpm", "-bits_per_raw_sample", "-aspect", "-flags", "-acodec", "-metadata", "-map_metadata", "-map_chapters", "-metadata_header_padding", "-fpsmax", "-r", "-fps_mode", "-enc_time_base", "-frames", "-aframes", "-vframes", "-video_size", "-pixel_format", "-framerate", "-s", "-vcodec", "-guess_layout_max", "-fflags", "-c", "-codec", "-f", "-map", "-ss", "-t", "-to", "-b", "-filter", "-vf", "-af", "-preset", "-crf", "-ar", "-ac", "-pix_fmt", "-hash", "-block_size", "-update", "-start_number", "-start_number_range", "-pattern_type", "-ts_from_file", "-frame_size", "-export_path_metadata", "-frame_pts", "-strftime", "-atomic_writing", "-protocol_opts", "-gifflags", "-gifimage", "-global_palette", "-loop", "-final_delay", "-write_id3v2", "-write_apetag", "-write_mpeg2", "-id3v2_version", "-write_id3v1", "-write_xing", "-ab", "-itsoffset", "-scodec", "-sub_charenc", "-subfps", "-keep_ass_markup", "-precision", "-serial_offset", "-page_duration", "-flvflags", "-safe", "-auto_convert", "-segment_time_metadata", "-recursion_depth", "-cluster_size_limit", "-cluster_time_limit", "-live", "-dash",
  // segment/stream_segment muxer AVOptions; the segment backend refuses the unsupported ones explicitly.
  "-reference_stream", "-segment_format", "-segment_format_options", "-segment_list", "-segment_header_filename", "-segment_list_flags", "-segment_list_size", "-segment_list_type", "-segment_atclocktime", "-segment_clocktime_offset", "-segment_clocktime_wrap_duration", "-segment_time", "-segment_time_delta", "-min_seg_duration", "-segment_times", "-segment_frames", "-segment_wrap", "-segment_list_entry_prefix", "-segment_start_number", "-segment_wrap_number", "-increment_tc", "-break_non_keyframes", "-individual_header_trailer", "-write_header_trailer", "-reset_timestamps", "-initial_offset", "-write_empty_segments",
  // dash muxer AVOptions (-frag_duration, -method, -http_user_agent and -http_persistent are listed with the mov and hls options); the DASH backend refuses the unsupported ones explicitly.
  "-seg_duration", "-use_template", "-use_timeline", "-single_file", "-single_file_name", "-init_seg_name", "-media_seg_name", "-window_size", "-extra_window_size", "-dash_segment_type", "-mpd_profile", "-streaming", "-ldash", "-lhls", "-remove_at_exit", "-global_sidx", "-hls_playlist", "-index_correction", "-ignore_io_errors", "-write_prft", "-frag_type", "-adaptation_sets", "-hls_master_name", "-master_m3u8_publish_rate", "-utc_timing_url", "-format_options", "-http_opts", "-timeout", "-target_latency", "-min_playback_rate", "-max_playback_rate", "-update_period", "-availability_start_time_ms", "-suggested_presentation_delay",
  // HLS muxer AVOptions; the HLS backend refuses the unsupported ones explicitly.
  "-hls_time", "-hls_init_time", "-hls_list_size", "-hls_playlist_type", "-hls_segment_filename", "-hls_flags", "-hls_allow_cache", "-hls_segment_type", "-hls_key_info_file", "-hls_enc", "-hls_enc_key", "-hls_enc_key_url", "-hls_enc_iv", "-master_pl_name", "-master_pl_publish_rate", "-var_stream_map", "-cc_stream_map", "-hls_subtitle_path", "-hls_vtt_options", "-hls_fmp4_init_filename", "-hls_fmp4_init_resend", "-method", "-http_user_agent", "-http_persistent", "-headers",
  // MPEG program stream muxer settings (packetsize, muxrate, preload); the program stream routes refuse -muxdelay/-muxpreload explicitly.
  "-packetsize", "-muxrate", "-preload", "-muxdelay", "-muxpreload",
  // mov/mp4/ismv fragmentation AVOptions; the MP4 copy backend parses them, other backends refuse them explicitly.
  "-movflags", "-packet_size", "-frag_duration", "-frag_size", "-min_frag_duration", "-fragment_index",
  // mpegts muxer m2ts_mode; only the pcm_bluray encode route applies it, the MPEG-TS copy routes refuse every mpegts_* option.
  "-mpegts_m2ts_mode",
  // ffv1 encoder AVOptions; the ffv1 backend refuses the unsupported ones (two-pass, remap) explicitly.
  "-level", "-coder", "-context", "-qtable", "-slicecrc", "-slices", "-g", "-pass", "-passlogfile", "-remap_mode", "-remap_optimizer",
  // native aac encoder AVOptions; the AAC encode job refuses the unimplemented ones (fast coder, PCE) explicitly.
  "-aac_coder", "-aac_ms", "-aac_is", "-aac_pns", "-aac_tns", "-aac_pce",
  // ProRes encoder AVOptions (-profile is listed above); -bits_per_mb/-quant_mat are prores_ks-only and prores_aw ignores them with a warning.
  "-vendor", "-bits_per_mb", "-quant_mat",
  // dca decoder AVOptions; the DTS route refuses channel_order/downmix explicitly.
  "-core_only", "-channel_order", "-downmix",
  // huffyuv/ffvhuff encoder AVOptions (-pred and -context are listed above); -non_deterministic with -context 1 is refused.
  "-non_deterministic",
  // v210 decoder / rawvideo demuxer custom_stride AVOption; out-of-range and non-integer values are refused by the packed 10-bit route.
  "-custom_stride",
  // nut muxer AVOptions (syncpoints, write_index) and the format strict alias; every other muxer refuses them as unsupported output options.
  "-syncpoints", "-write_index", "-f_strict",
  // subfile protocol AVOptions (libavformat/subfile.c start/end); the URL protocol layer refuses them on other inputs.
  "-start", "-end"]);
/**
 * libavutil/hash.c names av_hash_alloc accepts (av_strcasecmp, ASCII folding) whose digests are not ported: refused here, before any
 * backend runs. md5, sha160, sha224, sha256, crc32 and adler32 pass; other values pass too and the muxer refuses them as av_hash_alloc does.
 */
const unportedHashes = new Set(["murmur3", "ripemd128", "ripemd160", "ripemd256", "ripemd320", "sha512/224", "sha512/256", "sha384", "sha512"]);
const asciiLower = (value: string) => value.replace(/[A-Z]/g, letter => String.fromCharCode(letter.charCodeAt(0) + 32));
export class CliError extends Error {}
/** Initial supported subset. Unknown options fail explicitly until their semantics are implemented. */
export function parseArgv(argv: readonly string[]): ParsedCommand {
  const result: ParsedCommand = { global: [], inputs: [], outputs: [] };
  let pending: Option[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-i") {
      const url = argv[++i];
      if (url === undefined) throw new CliError("Missing input URL");
      result.inputs.push({ url, options: pending }); pending = []; continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const base = token.split(":")[0]!;
      const globalKey = ['-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(base) ? base : token;
      const global = globals.has(globalKey);
      if (!global && !flags.has(token) && !values.has(base)) throw new CliError(`Unsupported option: ${token}`);
      const takesValue = global ? globals.get(globalKey)! : !flags.has(token);
      const value = takesValue ? argv[++i] : null;
      if (value === undefined) throw new CliError(`Missing value for ${token}`);
      if (token === "-hash" && unportedHashes.has(asciiLower(value!))) throw new CliError(`Unsupported -hash algorithm: ${value} (implemented: md5, sha160, sha224, sha256, crc32, adler32)`);
      (global ? result.global : pending).push({ name: token, value });
    } else { result.outputs.push({ url: token, options: pending }); pending = []; }
  }
  if (pending.length) throw new CliError("Trailing options without a file");
  return result;
}
export { parseTimeDuration, TimeSyntaxError } from './time.js';
export { parseFrameLimit, FrameLimitError, nativeFrameLimitOption, nativeFrameLimitRejection } from './frame-limit.js';
