// The reference-host libm functions moved to @edge-ffmpeg/swresample (src/darwin-libm.ts) so that libavcodec ports
// (the Opus decoder's resampler filter and output gain) share them; this module keeps the filters' imports. See
// ../../NOTICE-DARWIN-LIBM.
export {darwinFma as fma,darwinAtan2,darwinCos,darwinExp,darwinExp10,darwinExp2,darwinHypot,darwinLog,darwinLog10,darwinLog2,darwinSin,darwinSinCos,darwinTan} from '@edge-ffmpeg/swresample';
