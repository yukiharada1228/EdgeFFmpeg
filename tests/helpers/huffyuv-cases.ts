import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';

export const REFERENCE='.build/reference/ffmpeg';
/** Scoped formats per encoder (8-bit layouts with frame storage here). */
export const huffyuvFormats=['yuv422p','rgb24','bgra'] as const;
export const ffvhuffFormats=['yuv420p','yuv422p','yuv444p','gray','gbrp','yuva420p','rgb24','bgra'] as const;

/** Deterministic xorshift32 stream. */
export function prng(seed:number):()=>number{let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state;};}

export type Pattern='smooth'|'noise'|'flat'|'edges';
export const patterns:readonly Pattern[]=['smooth','noise','flat','edges'];
/** Tight raw frames for the pixel format; patterns stress different table shapes. */
export function rawFrames(pixelFormat:string,width:number,height:number,count:number,pattern:Pattern,seed=1):Uint8Array{
 const layout=pixelLayout(pixelFormat,width,height),out=new Uint8Array(layout.bytes*count),random=prng(seed+width*7919+height*104729);
 for(let f=0;f<count;f++)for(const [p,plane]of layout.planes.entries()){
  const components=plane.rowBytes/plane.width;
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++){
   const c=x%components,px=Math.floor(x/components),at=f*layout.bytes+plane.offset+y*plane.rowBytes+x;
   let v:number;
   if(pattern==='flat')v=(37*(p+1)+11*c+f*3)&255;
   else if(pattern==='noise')v=random()&255;
   else if(pattern==='edges')v=((px>>2)+(y>>1)+f)&1?230-c*20:20+p*30;
   else v=(px*3+y*5+f*7+p*40+c*60+(random()&7))&255;
   out[at]=v;
  }
 }
 return out;
}
export function frameAt(raw:Uint8Array,pixelFormat:string,width:number,height:number,index:number):VideoFrameData{
 const layout=pixelLayout(pixelFormat,width,height),base=index*layout.bytes;
 return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>raw.subarray(base+plane.offset,base+plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata:{}};
}

export interface RiffChunk {readonly id:string;readonly offset:number;readonly size:number;readonly list?:string;readonly children?:RiffChunk[]}
/** Independent RIFF walker for test assertions (not the product demuxer). */
export function walkRiff(data:Uint8Array,start=12,end=data.length):RiffChunk[]{
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),chunks:RiffChunk[]=[];
 for(let at=start;at+8<=end;){
  const id=String.fromCharCode(...data.subarray(at,at+4)),size=view.getUint32(at+4,true);
  if(id==='LIST'||id==='RIFF'){const list=String.fromCharCode(...data.subarray(at+8,at+12));chunks.push({id,offset:at,size,list,children:walkRiff(data,at+12,at+8+size)});}
  else chunks.push({id,offset:at,size});
  at+=8+size+(size&1);
 }
 return chunks;
}
export function aviVideo(data:Uint8Array):{extradata:Uint8Array;bitCount:number;tag:string;packets:Uint8Array[];scale:number;rate:number}{
 const top=walkRiff(data),hdrl=top.find(chunk=>chunk.list==='hdrl')!,strl=hdrl.children!.find(chunk=>chunk.list==='strl')!,strf=strl.children!.find(chunk=>chunk.id==='strf')!,strh=strl.children!.find(chunk=>chunk.id==='strh')!,view=new DataView(data.buffer,data.byteOffset,data.byteLength);
 const movi=top.find(chunk=>chunk.list==='movi')!;
 // avidec.c: a biSize one byte short of an odd-padded strf excludes the pad byte.
 const biSize=view.getUint32(strf.offset+8,true),extradataSize=biSize===strf.size-1&&(biSize&1)?biSize-40:strf.size-40;
 return {extradata:data.slice(strf.offset+8+40,strf.offset+8+40+extradataSize),bitCount:view.getUint16(strf.offset+8+14,true),tag:String.fromCharCode(...data.subarray(strf.offset+8+16,strf.offset+8+20)),packets:movi.children!.filter(chunk=>chunk.id==='00dc').map(chunk=>data.slice(chunk.offset+8,chunk.offset+8+chunk.size)),scale:view.getUint32(strh.offset+8+20,true),rate:view.getUint32(strh.offset+8+24,true)};
}

export interface NativeRun {readonly status:number|null;readonly stderr:string;readonly output:Uint8Array}
/** Run Native with file input/output (seekable AVI). `before`/`after` surround -i. */
export function runNative(input:Uint8Array,before:readonly string[],after:readonly string[],extension='avi',threads1=false):NativeRun{
 const dir=mkdtempSync(join(tmpdir(),'edge-huffyuv-'));
 try{
  const source=join(dir,'input.bin'),target=join(dir,'output.'+extension);writeFileSync(source,input);
  const result=spawnSync(REFERENCE,['-nostdin','-v','error','-y',...before,'-i',source,...(threads1?['-threads','1']:[]),...after,target],{timeout:60000,maxBuffer:1<<26});
  let output=new Uint8Array();try{output=new Uint8Array(readFileSync(target));}catch{/* absent output */}
  return {status:result.status,stderr:String(result.stderr),output};
 }finally{rmSync(dir,{recursive:true,force:true});}
}
export function nativeEncodeAvi(raw:Uint8Array,codec:string,pixelFormat:string,width:number,height:number,options:readonly string[]=[]):NativeRun{
 return runNative(raw,['-f','rawvideo','-pix_fmt',pixelFormat,'-s',`${width}x${height}`],['-c:v',codec,...options,'-bitexact','-f','avi']);
}
