// SPDX-License-Identifier: LGPL-2.1-or-later
// Factored low-color state/configuration support. See ../NOTICE.
export const lowColorFormats=['pal8','rgb4_byte','bgr4_byte','rgb8','bgr8'] as const;
export const lowColorSources=['rgb0','bgr0','0rgb','0bgr','ya8','gray16be','ya16be','rgb48be','rgba64be','gray','monow','monob','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21',...lowColorFormats] as const;
