// SPDX-License-Identifier: LGPL-2.1-or-later
// 8-bit pixel-format mapping from pinned ffv1enc.c
// ff_ffv1_encode_setup_plane_info and ffv1_parse.c ff_ffv1_parse_header.
export interface Ffv1PlaneShape { readonly bytesPerPixel: number; readonly hShift: number; readonly vShift: number }
export interface Ffv1PixelFormat {
  readonly name: 'yuv420p' | 'yuv422p' | 'yuv444p' | 'yuva420p' | 'gray' | 'bgr0' | 'bgra';
  readonly colorspace: 0 | 1;
  readonly chromaPlanes: boolean;
  readonly transparency: boolean;
  readonly hShift: number;
  readonly vShift: number;
  readonly planes: readonly Ffv1PlaneShape[];
}
const luma = {bytesPerPixel: 1, hShift: 0, vShift: 0};
const formats: readonly Ffv1PixelFormat[] = [
  {name: 'yuv420p', colorspace: 0, chromaPlanes: true, transparency: false, hShift: 1, vShift: 1, planes: [luma, {bytesPerPixel: 1, hShift: 1, vShift: 1}, {bytesPerPixel: 1, hShift: 1, vShift: 1}]},
  {name: 'yuv422p', colorspace: 0, chromaPlanes: true, transparency: false, hShift: 1, vShift: 0, planes: [luma, {bytesPerPixel: 1, hShift: 1, vShift: 0}, {bytesPerPixel: 1, hShift: 1, vShift: 0}]},
  {name: 'yuv444p', colorspace: 0, chromaPlanes: true, transparency: false, hShift: 0, vShift: 0, planes: [luma, luma, luma]},
  {name: 'yuva420p', colorspace: 0, chromaPlanes: true, transparency: true, hShift: 1, vShift: 1, planes: [luma, {bytesPerPixel: 1, hShift: 1, vShift: 1}, {bytesPerPixel: 1, hShift: 1, vShift: 1}, luma]},
  {name: 'gray', colorspace: 0, chromaPlanes: false, transparency: false, hShift: 0, vShift: 0, planes: [luma]},
  {name: 'bgr0', colorspace: 1, chromaPlanes: true, transparency: false, hShift: 0, vShift: 0, planes: [{bytesPerPixel: 4, hShift: 0, vShift: 0}]},
  {name: 'bgra', colorspace: 1, chromaPlanes: true, transparency: true, hShift: 0, vShift: 0, planes: [{bytesPerPixel: 4, hShift: 0, vShift: 0}]}
];
/** Supported 8-bit FFV1 pixel formats (little-endian RGB32 = bgra, 0RGB32 = bgr0). */
export function ffv1PixelFormat(name: string): Ffv1PixelFormat | null {
  const key = name === 'gray8' ? 'gray' : name;
  return formats.find(format => format.name === key) ?? null;
}
/** ff_ffv1_parse_header mapping for 8-bit streams; null for anything outside the scoped subset. */
export function ffv1DecodedFormat(colorspace: number, chromaPlanes: boolean, transparency: boolean, hShift: number, vShift: number): Ffv1PixelFormat | null {
  return formats.find(format => format.colorspace === colorspace && format.transparency === transparency && (colorspace === 1 || (format.chromaPlanes === chromaPlanes && (!chromaPlanes || (format.hShift === hShift && format.vShift === vShift))))) ?? null;
}
