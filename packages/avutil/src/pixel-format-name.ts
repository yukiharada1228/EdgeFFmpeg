// SPDX-License-Identifier: LGPL-2.1-or-later
// Names and lookup semantics from pinned libavutil/pixdesc.c and avstring.c.
// Copyright (c) 2009 Michael Niedermayer. See ../NOTICE.
/** Every named pixel descriptor in the fixed reference, including hardware names.
 * Recognition does not imply frame storage or conversion support. */
export const videoPixelFormatNames:readonly string[]=Object.freeze(`
yuv420p yuyv422 yvyu422 y210le y210be rgb24 bgr24 x2rgb10le x2rgb10be x2bgr10le x2bgr10be yuv422p
yuv444p yuv410p yuv411p yuvj411p gray monow monob pal8 yuvj420p yuvj422p yuvj444p uyvy422
uyyvyy411 bgr8 bgr4 bgr4_byte rgb8 rgb4 rgb4_byte nv12 nv21 argb rgba abgr
bgra 0rgb rgb0 0bgr bgr0 gray9be gray9le gray10be gray10le gray12be gray12le gray14be
gray14le gray16be gray16le gray32be gray32le yuv440p yuvj440p yuv440p10le yuv440p10be yuv440p12le yuv440p12be yuva420p
yuva422p yuva444p yuva420p9be yuva420p9le yuva422p9be yuva422p9le yuva444p9be yuva444p9le yuva420p10be yuva420p10le yuva422p10be yuva422p10le
yuva444p10be yuva444p10le yuva420p16be yuva420p16le yuva422p16be yuva422p16le yuva444p16be yuva444p16le rgb48be rgb48le rgba64be rgba64le
rgb565be rgb565le rgb555be rgb555le rgb444be rgb444le bgr48be bgr48le bgra64be bgra64le bgr565be bgr565le
bgr555be bgr555le bgr444be bgr444le vaapi yuv420p9le yuv420p9be yuv420p10le yuv420p10be yuv420p12le yuv420p12be yuv420p14le
yuv420p14be yuv420p16le yuv420p16be yuv422p9le yuv422p9be yuv422p10le yuv422p10be yuv422p12le yuv422p12be yuv422p14le yuv422p14be yuv422p16le
yuv422p16be yuv444p16le yuv444p16be yuv444p10le yuv444p10be yuv444p10msble yuv444p10msbbe yuv444p9le yuv444p9be yuv444p12le yuv444p12be yuv444p12msble
yuv444p12msbbe yuv444p14le yuv444p14be d3d11va_vld dxva2_vld ya8 ya16le ya16be videotoolbox_vld gbrp gbrp9le gbrp9be
gbrp10le gbrp10be gbrp10msble gbrp10msbbe gbrp12le gbrp12be gbrp12msble gbrp12msbbe gbrp14le gbrp14be gbrp16le gbrp16be
gbrap gbrap16le gbrap16be gbrap32le gbrap32be vdpau xyz12le xyz12be bayer_bggr8 bayer_bggr16le bayer_bggr16be bayer_rggb8
bayer_rggb16le bayer_rggb16be bayer_gbrg8 bayer_gbrg16le bayer_gbrg16be bayer_grbg8 bayer_grbg16le bayer_grbg16be nv16 nv20le nv20be qsv
mediacodec mmal cuda amf vyu444 uyva ayuv ayuv64le ayuv64be p010le p010be p012le
p012be p016le p016be gbrap14le gbrap14be gbrap12le gbrap12be gbrap10le gbrap10be d3d11 d3d12 gbrpf32be
gbrpf32le gbrapf32be gbrapf32le gbrpf16be gbrpf16le gbrapf16be gbrapf16le drm_prime opencl grayf32be grayf32le grayf16be
grayf16le yaf32be yaf32le yaf16be yaf16le yuva422p12be yuva422p12le yuva444p12be yuva444p12le nv24 nv42 vulkan
p210be p210le p410be p410le p216be p216le p416be p416le vuya vuyx rgbf16be rgbf16le
rgbaf16be rgbaf16le y212le y212be xv30le xv30be xv36le xv36be xv48le xv48be v30xle v30xbe
rgbf32be rgbf32le rgb96be rgb96le rgbaf32be rgbaf32le rgba128be rgba128le p212be p212le p412be p412le
y216le y216be ohcodec
`.trim().split(/\s+/));
const names=new Set(videoPixelFormatNames);
const aliases:Readonly<Record<string,string>>=Object.freeze({"gray8":"gray","y8":"gray","y9be":"gray9be","y9le":"gray9le","y10be":"gray10be","y10le":"gray10le","y12be":"gray12be","y12le":"gray12le","y14be":"gray14be","y14le":"gray14le","y16be":"gray16be","y16le":"gray16le","y32be":"gray32be","y32le":"gray32le","gray8a":"ya8","yf32be":"grayf32be","yf32le":"grayf32le"});
/** av_get_pix_fmt lookup for the pinned little-endian targets, without allocating
 * pixels. Canonical names are case sensitive; descriptor aliases are ASCII-folded. */
export function resolveVideoPixelFormatName(text:string):string|undefined{
 if(text==='rgb32')text='bgra';else if(text==='bgr32')text='rgba';
 const lookup=(value:string)=>{if(names.has(value))return value;const folded=value.replace(/[A-Z]/g,character=>character.toLowerCase());return Object.hasOwn(aliases,folded)?aliases[folded]:undefined;};
 return lookup(text)??lookup((text+'le').slice(0,31));
}
