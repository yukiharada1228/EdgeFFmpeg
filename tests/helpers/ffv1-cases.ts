import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';

export const ffv1Formats=['yuv420p','yuv422p','yuv444p','yuva420p','gray','bgr0','bgra'] as const;
export type Ffv1CaseFormat=typeof ffv1Formats[number];
export const ffv1Patterns=['gradient','noise','flat','stripes'] as const;
export type Ffv1Pattern=typeof ffv1Patterns[number];
const shapes:Record<Ffv1CaseFormat,readonly (readonly [number,number,number])[]>={yuv420p:[[1,0,0],[1,1,1],[1,1,1]],yuv422p:[[1,0,0],[1,1,0],[1,1,0]],yuv444p:[[1,0,0],[1,0,0],[1,0,0]],yuva420p:[[1,0,0],[1,1,1],[1,1,1],[1,0,0]],gray:[[1,0,0]],bgr0:[[4,0,0]],bgra:[[4,0,0]]};
export const ffv1Budget={maxFrameBytes:1<<25,maxPacketBytes:1<<25};

/** Deterministic tight frames: smooth gradients, LCG noise, flat areas and long runs (golomb run mode). */
export function ffv1Frame(pixel:Ffv1CaseFormat,width:number,height:number,pattern:Ffv1Pattern,seed=1):{frame:VideoFrameData;wire:Uint8Array}{
 let state=(seed*2654435761)>>>0;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state>>>24;};
 const planes=shapes[pixel].map(([bytes,hs,vs],planeIndex)=>{
  const w=Math.ceil(width/2**hs),h=Math.ceil(height/2**vs),data=new Uint8Array(w*h*bytes);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)for(let c=0;c<bytes;c++){
   const at=(y*w+x)*bytes+c,component=planeIndex*4+c;let v:number;
   if(pattern==='gradient')v=(x*7+y*3+component*40+seed*11)&255;
   else if(pattern==='noise')v=next();
   else if(pattern==='flat')v=(component*60+seed*5)&255;
   else v=((x>>2)+(y>>3)*3+component)%3===0?(next()&255):(component*50+(y>>2)*17)&255;
   data[at]=v;
  }
  return {data,stride:w*bytes};
 });
 const wire=new Uint8Array(planes.reduce((sum,plane)=>sum+plane.data.length,0));let at=0;for(const plane of planes){wire.set(plane.data,at);at+=plane.data.length;}
 return {frame:{width,height,pixelFormat:pixel,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:null,metadata:{}},wire};
}
/** bgr0 decoders write zero into the padding byte. */
export function ffv1Expected(pixel:Ffv1CaseFormat,wire:Uint8Array):Uint8Array{return pixel==='bgr0'?wire.map((v,i)=>i%4===3?0:v):wire;}

export interface NativeFfv1 {status:number|null;stderr:string;extradata:Uint8Array|null;packets:{data:Uint8Array;key:boolean}[];file:string}
const hex=(block:string)=>Uint8Array.from(Buffer.from(block.split('\n').map(line=>line.slice(10,49).replace(/ /g,'')).join(''),'hex'));
/** Probe extradata and every packet (data + key flag) of a Native-written file. */
export function probeFfv1File(file:string):{extradata:Uint8Array|null;packets:{data:Uint8Array;key:boolean}[]}{
 const probe=spawnSync('.build/reference/ffprobe',['-v','error','-show_streams','-show_packets','-show_data','-select_streams','v:0',file],{maxBuffer:1<<28,timeout:60000});
 if(probe.status!==0)throw new Error(String(probe.stderr));
 const text=String(probe.stdout),extradata=/extradata=\n([\s\S]*?)\n\n/.exec(text);
 const packets=[...text.matchAll(/\[PACKET\][\s\S]*?flags=(\S+)[\s\S]*?data=\n([\s\S]*?)\n\n/g)].map(match=>({key:match[1]!.startsWith('K'),data:hex(match[2]!)}));
 return {extradata:extradata?hex(extradata[1]!):null,packets};
}
export function withFfv1Dir<T>(run:(dir:string)=>T):T{const dir=mkdtempSync(join(tmpdir(),'edge-ffv1-'));try{return run(dir);}finally{rmSync(dir,{recursive:true,force:true});}}
/** Native ffv1 encode of tight raw frames into a container file, then probed back. */
export function nativeFfv1Encode(dir:string,wire:Uint8Array,pixel:string,width:number,height:number,args:readonly string[],extension='nut'):NativeFfv1{
 const input=join(dir,'input.raw'),file=join(dir,`native.${extension}`);writeFileSync(input,wire);rmSync(file,{force:true});
 const run=spawnSync('.build/reference/ffmpeg',['-nostdin','-v','error','-f','rawvideo','-pixel_format',pixel,'-video_size',`${width}x${height}`,'-i',input,'-c:v','ffv1',...args,'-y',file],{timeout:60000,maxBuffer:1<<26});
 if(run.status!==0)return {status:run.status,stderr:String(run.stderr),extradata:null,packets:[],file};
 return {status:0,stderr:String(run.stderr),...probeFfv1File(file),file};
}
/** Native decode of a file to tight rawvideo in the given pixel format. */
export function nativeFfv1Decode(file:string,pixel:string,extra:readonly string[]=[]):Uint8Array{
 const run=spawnSync('.build/reference/ffmpeg',['-nostdin','-v','error','-threads','1','-i',file,...extra,'-f','rawvideo','-pix_fmt',pixel,'pipe:1'],{timeout:60000,maxBuffer:1<<28});
 if(run.status!==0)throw new Error(String(run.stderr));
 return Uint8Array.from(run.stdout);
}
export function concat(parts:readonly Uint8Array[]):Uint8Array{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;}
export function framePixels(frame:VideoFrameData):Uint8Array{return concat(frame.planes);}
/** Encoder option profiles as [native CLI args, API config]. */
export const ffv1Profiles:readonly {name:string;args:string[];config:{level?:number;coder?:number;context?:number;gopSize?:number;slices?:number;sliceCrc?:number;qtable?:number;strict?:number}}[]=[
 {name:'default',args:[],config:{}},
 {name:'level0',args:['-level','0'],config:{level:0}},
 {name:'level1',args:['-level','1'],config:{level:1}},
 {name:'level3',args:['-level','3'],config:{level:3}},
 {name:'coder0-context1',args:['-coder','0','-context','1'],config:{coder:0,context:1}},
 {name:'coder1',args:['-coder','1'],config:{coder:1}},
 {name:'coder1-context1',args:['-coder','1','-context','1'],config:{coder:1,context:1}},
 {name:'range_def',args:['-coder','range_def'],config:{coder:-2}},
 {name:'slices4',args:['-slices','4'],config:{slices:4}},
 {name:'slices6-coder1',args:['-slices','6','-coder','1'],config:{slices:6,coder:1}},
 {name:'level1-coder1-context1',args:['-level','1','-coder','1','-context','1'],config:{level:1,coder:1,context:1}},
 {name:'level0-context1',args:['-level','0','-context','1'],config:{level:0,context:1}},
 {name:'gop1',args:['-g','1'],config:{gopSize:1}},
 {name:'gop3-coder2',args:['-g','3','-coder','2'],config:{gopSize:3,coder:2}},
 {name:'slicecrc0',args:['-slicecrc','0'],config:{sliceCrc:0}},
 {name:'level2-experimental',args:['-level','2','-strict','-2','-coder','1'],config:{level:2,strict:-2,coder:1}},
 {name:'qtable8bit',args:['-qtable','8bit'],config:{qtable:0}},
 {name:'qtable2-context1',args:['-qtable','2','-context','1','-coder','1'],config:{qtable:2,context:1,coder:1}}
];
