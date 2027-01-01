import {expect,it} from 'vitest';
import {videoPixelFormatNames,resolveVideoPixelFormatName,pixelLayout} from '@edge-ffmpeg/avutil';
it('recognizes the complete pinned descriptor name set independently of pixel storage',()=>{
 expect(videoPixelFormatNames).toHaveLength(267);expect(new Set(videoPixelFormatNames).size).toBe(267);expect(Object.isFrozen(videoPixelFormatNames)).toBe(true);for(const name of videoPixelFormatNames)expect(resolveVideoPixelFormatName(name)).toBe(name);
 expect(resolveVideoPixelFormatName('cuda')).toBe('cuda');expect(()=>pixelLayout('cuda',1,1)).toThrow();expect(resolveVideoPixelFormatName('gray16le')).toBe('gray16le');expect(pixelLayout('gray16le',1,1).bytes).toBe(2);expect(resolveVideoPixelFormatName('gray12le')).toBe('gray12le');expect(()=>pixelLayout('gray12le',1,1)).toThrow();
});
it('resolves descriptor aliases and the pinned little-endian shorthand rules',()=>{
 for(const [name,wanted]of [['rgb32','bgra'],['bgr32','rgba'],['gray8','gray'],['GRAY8','gray'],['Y8','gray'],['gray16','gray16le'],['Y16','gray16le'],['rgb48','rgb48le'],['rgbaf32','rgbaf32le'],['YF32','grayf32le']] as const)expect(resolveVideoPixelFormatName(name)).toBe(wanted);
});
it('rejects unknown names and inherited object properties without numeric-id coercion',()=>{
 for(const name of ['toString','constructor','__proto__','RGB24','GRAY','gray8 ','0','2','','none','not_a_pix_fmt'])expect(resolveVideoPixelFormatName(name)).toBeUndefined();
});
