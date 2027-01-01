import {describe,expect,it} from 'vitest';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {findImage2Range,image2OpenedProbeScore,image2Packets,image2UnopenedProbeScore,readImage2Header,Image2DemuxError,Image2OpenError,Image2ResourceError,image2DemuxerCodec} from '@edge-ffmpeg/containers';
import type {Image2DemuxOptions,Image2DemuxSource} from '@edge-ffmpeg/containers';

/** Deterministic xorshift for generated existence sets. */
function random(seed:number){let x=seed>>>0||1;return ()=>{x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;return x/4294967296;};}
const sourceOf=(names:ReadonlySet<string>,contents:ReadonlyMap<string,Uint8Array>=new Map()):Image2DemuxSource&{opens:string[]}=>{
 const opens:string[]=[];
 return {opens,async exists(path){return names.has(path);},async open(path){opens.push(path);const data=contents.get(path);if(!data)throw new InputNotFoundError(path);return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,3));}} satisfies ReadHandle;}};
};
/**
 * Independent restatement of img2dec.c find_image_range: a linear scan for the first index, then the same
 * doubling probe written as an explicit list of candidate offsets (1, 2, 4, ...) restarted from each accepted jump.
 */
function naiveRange(exists:(n:number)=>boolean,start:number,range:number):{first:number;last:number}|null{
 const firsts=Array.from({length:range},(_,i)=>start+i).filter(exists);
 if(!firsts.length)return null;
 let last=firsts[0]!;
 for(;;){
  const offsets:number[]=[];for(let o=1;o<=1<<30;o*=2)offsets.push(o);
  let jump=0;
  for(const offset of offsets){if(!exists(last+offset))break;jump=offset;}
  if(jump>=1<<30)return null;
  if(jump===0)return {first:firsts[0]!,last};
  last+=jump;
 }
}
const options=(overrides:Partial<Image2DemuxOptions>={}):Image2DemuxOptions=>({patternType:'default',startNumber:0,startNumberRange:5,loop:false,frameRate:{num:25n,den:1n},maxPacketBytes:1<<20,maxReadBytes:65536,signal:new AbortController().signal,...overrides});
describe('image2 demuxer core (img2dec.c)',()=>{
 it('finds the same first and last index as a naive restatement over 3000 generated sequences',async()=>{
  const next=random(2027);let compared=0,found=0;
  for(let trial=0;trial<3000;trial++){
   const present=new Set<number>(),base=Math.floor(next()*20)-5,length=Math.floor(next()*40);
   for(let i=0;i<length;i++)if(next()<0.85)present.add(base+i);
   for(let i=0;i<3;i++)present.add(Math.floor(next()*120)-10);
   const start=Math.floor(next()*16)-6,range=1+Math.floor(next()*8);
   const names=new Set([...present].map(n=>`/s/f${n<0?'-'+String(-n).padStart(3,'0'):String(n).padStart(3,'0')}.bmp`));
   const expected=naiveRange(n=>present.has(n),start,range);
   const actual=await findImage2Range('/s/f%03d.bmp',start,range,sourceOf(names),new AbortController().signal);
   expect(actual,`${[...present].sort((a,b)=>a-b).join(',')} start ${start} range ${range}`).toEqual(expected);
   compared++;if(expected)found++;
  }
  expect(compared).toBe(3000);expect(found).toBeGreaterThan(1500);
 });
 it('resolves the pattern type, the PT_NONE fallback, duration and the ENOENT failure',async()=>{
  const names=new Set(['/a1.ppm','/a2.ppm','/a3.ppm','/one.bmp','/lit%d.ppm']);
  expect(await readImage2Header('/a%d.ppm',options(),sourceOf(names))).toMatchObject({patternType:'sequence',first:1,last:3,duration:3n,timeBase:{num:1n,den:25n},codec:'ppm'});
  expect(await readImage2Header('/one.bmp',options(),sourceOf(names))).toMatchObject({patternType:'none',first:1,last:1,duration:1n,codec:'bmp'});
  // No %d image, but the literal name exists: the fallback reads it as one image.
  expect(await readImage2Header('/lit%d.ppm',options({startNumber:7}),sourceOf(names))).toMatchObject({patternType:'none',duration:1n});
  // pattern_type none never checks existence.
  expect(await readImage2Header('/missing.ppm',options({patternType:'none'}),sourceOf(names))).toMatchObject({patternType:'none',duration:1n});
  await expect(readImage2Header('/z%d.ppm',options({startNumber:-2,startNumberRange:3}),sourceOf(names))).rejects.toThrow(new Image2DemuxError('ENOENT',"Could find no file or sequence with path '/z%d.ppm' and index in the range -2-0",254));
  await expect(readImage2Header('/a%d.ppm',options({startNumber:2147483647,startNumberRange:2}),sourceOf(names))).rejects.toBeInstanceOf(Image2ResourceError);
  expect(await readImage2Header('/x%d.jpeg',options({frameRate:{num:30000n,den:1001n}}),sourceOf(new Set(['/x0.jpeg'])))).toMatchObject({first:0,last:0,timeBase:{num:1001n,den:30000n},codec:'mjpeg'});
 });
 it('reads whole files as key packets, wraps with loop, stops at an empty file and reports unopenable ones',async()=>{
  const contents=new Map([['/p1.ppm',Uint8Array.of(1,2,3,4,5,6,7)],['/p2.ppm',Uint8Array.of(9)],['/p3.ppm',Uint8Array.of(8,8)]]);
  const names=new Set(contents.keys()),source=sourceOf(names,contents);
  const header=await readImage2Header('/p%d.ppm',options(),source);
  const collected:string[]=[];for await(const packet of image2Packets('/p%d.ppm',header,options(),source))collected.push(`${packet.filename}:${packet.pts}:${packet.duration}:${packet.flags}:${[...packet.data].join('.')}`);
  expect(collected).toEqual(['/p1.ppm:0:1:1:1.2.3.4.5.6.7','/p2.ppm:1:1:1:9','/p3.ppm:2:1:1:8.8']);
  const looped:string[]=[];for await(const packet of image2Packets('/p%d.ppm',header,options({loop:true}),source)){looped.push(`${packet.number}@${packet.pts}`);if(looped.length===7)break;}
  expect(looped).toEqual(['1@0','2@1','3@2','1@3','2@4','3@5','1@6']);
  contents.set('/p2.ppm',new Uint8Array(0));
  const short:bigint[]=[];for await(const packet of image2Packets('/p%d.ppm',header,options(),sourceOf(names,contents)))short.push(packet.pts!);
  expect(short).toEqual([0n]);
  contents.delete('/p2.ppm');
  const iterator=image2Packets('/p%d.ppm',header,options(),sourceOf(names,contents));
  expect((await iterator.next()).value?.pts).toBe(0n);
  await expect(iterator.next()).rejects.toThrow(new Image2OpenError('/p2.ppm',null).message);
  await expect(image2Packets('/p%d.ppm',header,options({maxPacketBytes:4}),sourceOf(names,new Map([['/p1.ppm',new Uint8Array(5)]]))).next()).rejects.toBeInstanceOf(Image2ResourceError);
 });
 it('scores names like img_read_probe and guesses codecs like ff_guess_image2_codec',()=>{
  const naive=(url:string,opened:boolean)=>{
   const tags=new Set(['jpeg','jpg','jps','mpo','ljpg','jls','png','pns','mng','ppm','pnm','pgm','pgmyuv','pbm','pam','bmp','qoi','tif','tiff','raw','y','webp']);
   const extension=url.includes('.')?url.slice(url.lastIndexOf('.')+1).toLowerCase():'';
   if(!tags.has(extension))return 0;
   const singleD=/^(?:[^%]|%%)*%\d*d(?:[^%]|%%)*$/.test(url);
   if(singleD)return 100;if(/[*?{]/.test(url))return 52;if(!opened)return 0;
   return extension==='raw'?5:50;
  };
  for(const url of ['a%d.bmp','a%03d.JPG','a%%d.ppm','a%d%d.bmp','b*.png','c{1,2}.pgm','plain.bmp','x.raw','x.gif','x%d.gif','y.tif','q%5d.qoi','n%x.bmp','none','pic.webp','k%d.ljpg'])
   for(const opened of [false,true])expect((opened?image2OpenedProbeScore:image2UnopenedProbeScore)(url),`${url} ${opened}`).toBe(naive(url,opened));
  expect(['x.ljpg','x.jps','x.pix','x.pnm','x.dat','x.gif'].map(image2DemuxerCodec)).toEqual(['mjpeg','mjpeg',null,'ppm',null,null]);
 });
});
describe('image2 input command planning',()=>{
 const run=async(argv:readonly string[],names:readonly string[]=['/b1.bmp'])=>{
  let writes=0;
  const bmp=Uint8Array.from([66,77,58,0,0,0,0,0,0,0,54,0,0,0,40,0,0,0,1,0,0,0,1,0,0,0,1,0,24,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,2,3,0]);
  const engine=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(path){if(!names.includes(path))throw new InputNotFoundError(path);return {size:BigInt(bmp.length),async readAt(offset,length){return bmp.slice(Number(offset),Number(offset)+length);}};},async openWrite(){writes++;const chunks:Uint8Array[]=[];return {async write(chunk){chunks.push(chunk);},async commit(){},async abort(){}};}}});
  const result=await engine.exec(argv);return {result,writes};
 };
 it('parses the demuxer AVOptions with Native statuses before opening anything',async()=>{
  for(const [args,status] of [[['-start_number','99999999999'],222],[['-start_number_range','0'],222],[['-start_number','x'],234],[['-loop','2'],234],[['-framerate','0'],234],[['-pattern_type','0'],234],[['-pattern_type','glob+sequence'],234],[['-pattern_type','none','-start_number','1e11'],222]] as const){
   const {result,writes}=await run([...args,'-i','/b%d.bmp','-f','framecrc','/out']);
   expect(result.exitCode,args.join(' ')).toBe(status);expect(writes).toBe(0);
  }
  // Expression constants: min/max/default of each option, the unit constants of pattern_type.
  for(const args of [['-start_number','min+2147483649'],['-start_number_range','default'],['-pattern_type','sequence'],['-pattern_type','2'],['-pattern_type','default'],['-loop','off']]){
   const {result}=await run([...args,'-i','/b%d.bmp','-f','framecrc','/out']);expect(result.exitCode,args.join(' ')).toBe(0);
  }
 });
 it('refuses unported requests before any output is opened',async()=>{
  for(const argv of [
   ['-i','/b%d.bmp','-pix_fmt','rgb24','-f','rawvideo','/out'],['-i','/b%d.bmp','-vf','null','-f','framecrc','/out'],['-loop','1','-i','/b%d.bmp','-f','framecrc','/out'],
   ['-i','/b%d.bmp','-f','matroska','/out'],['-i','/b%d.bmp','-c:v','bmp','-f','image2pipe','/out'],['-ss','1','-i','/b%d.bmp','-f','framecrc','/out'],
   ['-f','image2','-pattern_type','glob','-i','/b?.bmp','-f','framecrc','/out'],['-pixel_format','rgb24','-i','/b%d.bmp','-f','framecrc','/out'],['-c:v','tiff','-i','/b%d.bmp','-f','framecrc','/out'],
   ['-i','/b%d.bmp','-f','framecrc','/b%d.bmp'],['-i','/b%5000d.bmp','-f','framecrc','/out'],
  ]){
   const {result,writes}=await run(argv);
   expect(result.exitCode,argv.join(' ')).toBe(1);expect(writes,argv.join(' ')).toBe(0);
  }
 });
});
