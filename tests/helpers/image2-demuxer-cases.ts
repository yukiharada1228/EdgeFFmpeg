// Native-encoded image sequences for the image2 demuxer suites. Every file is written by the pinned reference
// ffmpeg (testsrc/rgbtestsrc pictures through its bmp, pnm family, qoi, gif and mjpeg encoders), so decoding
// them exercises the same decoders Native uses.
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

export interface Image2Sequence {
 /** Pattern (relative to the fixture root, used as /<pattern> by Edge). */
 readonly pattern:string;
 /** Input options that select the decoder when the extension does not. */
 readonly before:readonly string[];
 readonly codec:string;
 readonly files:ReadonlyMap<string,Uint8Array>;
}
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Encodes `frames` pictures of a lavfi source into numbered files `stem%d.ext` (start 1) and returns them by name. */
function encode(source:string,frames:number,stem:string,extension:string,args:readonly string[]):Map<string,Uint8Array>{
 const directory=mkdtempSync(join(tmpdir(),'edge-image2-fixture-'));
 try{
  const result=spawnSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i',source,'-frames:v',String(frames),...args,'-f','image2',join(directory,`${stem}%d.${extension}`)],{timeout:30000});
  if(result.status!==0)throw new Error(`fixture ${stem}.${extension}: ${String(result.stderr)}`);
  return new Map(readdirSync(directory).sort().map(name=>[name,new Uint8Array(readFileSync(join(directory,name)))]));
 }finally{rmSync(directory,{recursive:true,force:true});}
}
/** The sequences of the suite: each decoder and its common storage formats, odd and even sizes. */
export function image2Sequences():Image2Sequence[]{
 const test=(size:string)=>`testsrc=size=${size}:rate=5`,rgb=(size:string)=>`rgbtestsrc=size=${size}:rate=5`;
 const rows:[string,number,string,string,string[],string[],string][]=[
  [test('16x12'),4,'b','bmp',[],[],'bmp'],
  [test('17x9'),3,'p8','bmp',['-pix_fmt','pal8'],[],'bmp'],
  [rgb('13x7'),3,'ba','bmp',['-pix_fmt','bgra'],[],'bmp'],
  [test('19x5'),3,'r5','bmp',['-pix_fmt','rgb555le'],[],'bmp'],
  [test('15x8'),3,'mb','bmp',['-pix_fmt','monob'],[],'bmp'],
  [test('16x12'),4,'pp','ppm',[],[],'ppm'],
  [rgb('11x7'),3,'pn','pnm',[],[],'ppm'],
  [test('13x9'),3,'pg','pgm',[],[],'pgm'],
  [test('14x10'),3,'pw','pgm',['-pix_fmt','gray16be'],[],'pgm'],
  [test('16x12'),3,'py','pgmyuv',[],[],'pgmyuv'],
  [test('17x7'),3,'pb','pbm',[],[],'pbm'],
  [test('12x6'),3,'pa','pam',[],[],'pam'],
  [rgb('9x5'),3,'pr','pam',['-pix_fmt','rgba'],[],'pam'],
  [test('10x6'),3,'p6','pam',['-pix_fmt','rgb48be'],[],'pam'],
  [test('18x10'),3,'q3','qoi',[],[],'qoi'],
  [rgb('7x5'),3,'q4','qoi',['-pix_fmt','rgba'],[],'qoi'],
  [test('32x24'),3,'j','jpg',['-q:v','3'],[],'mjpeg'],
  [test('33x17'),3,'j4','jpeg',['-q:v','5','-pix_fmt','yuvj444p'],[],'mjpeg'],
  [test('24x16'),3,'jg','gif',['-c:v','gif'],['-c:v','gif','-f','image2'],'gif'],
 ];
 return rows.map(([source,frames,stem,extension,args,before,codec])=>({pattern:`${stem}%d.${extension}`,before,codec,files:encode(source,frames,stem,extension,args)}));
}
