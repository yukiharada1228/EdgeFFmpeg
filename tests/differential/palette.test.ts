import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {PaletteGenerator,PaletteUser,compileMultiInputVideoFilterGraph,createReplayVideoExecution,parsePalettegenOptions,parsePaletteuseOptions} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
const ffmpeg=resolve('.build/reference/ffmpeg');
let seed=7;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>8;};
/** bgra frames: 0 noise, 1 gradients, 2 a 13-colour set, 3 noise with varying alpha (equal-Lab ties in the median cut). */
function bgraImage(w:number,h:number,frames:number,kind:number):Uint8Array{
 const out=new Uint8Array(w*h*4*frames);
 for(let f=0;f<frames;f++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const i=((f*h+y)*w+x)*4;let r:number,g:number,b:number,a=255;
  if(kind===0){r=random()&255;g=random()&255;b=random()&255;}
  else if(kind===1){r=(x*255/w)|0;g=(y*255/h)|0;b=((x+y+f*9)*7)&255;}
  else if(kind===2){const c=random()%13;r=c*19&255;g=c*53&255;b=c*101&255;}
  else{r=(x*37+f*11)&255;g=(y*91)&255;b=random()&0xf0;a=(random()&1)?255:(random()&255);}
  out[i]=b;out[i+1]=g;out[i+2]=r;out[i+3]=a;
 }
 return out;
}
const pattern=(bytes:number,salt:number)=>{let s=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return i%3===0?s>>>24:(i*37+salt*13)&255;});};
const bgraFrame=(data:Uint8Array,w:number,h:number,n:number):VideoFrameData=>({width:w,height:h,pixelFormat:'bgra',planes:[data.slice(n*w*h*4,(n+1)*w*h*4)],linesizes:[w*4],pts:{value:BigInt(n),timeBase:{num:1n,den:25n}},metadata:{}});
const native=(args:readonly string[])=>{const result=spawnSync(ffmpeg,['-v','error',...args],{maxBuffer:1<<28,timeout:60000});expect(result.error).toBeUndefined();return result;};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler}});
const media=()=>createMediaBackend({pixelArithmetic:'aarch64'});
const generators=['palettegen','palettegen=max_colors=16','palettegen=reserve_transparent=0','palettegen=stats_mode=diff','palettegen=stats_mode=single','palettegen=max_colors=2:reserve_transparent=0','palettegen=max_colors=255:transparency_color=red','palettegen=7:1:0x102030:full'];
const users=['dither=none','dither=bayer','dither=bayer:bayer_scale=0','dither=bayer:bayer_scale=5','dither=heckbert','dither=floyd_steinberg','dither=sierra2','dither=sierra2_4a','dither=sierra3','dither=burkes','dither=atkinson','diff_mode=rectangle','dither=none:alpha_threshold=0','dither=floyd_steinberg:alpha_threshold=255','new=1','sierra3:3:rectangle:0:200'];
it('matches native palettegen and paletteuse on bgra frames: histogram, median cut, tree search and every dither',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-palette-kernel-'));let generated=0,used=0;
 try{
  for(const kind of [0,1,2,3])for(const [w,h,frames] of [[17,9,3],[40,30,2],[64,48,3]] as const)for(const randomPalette of [false,true]){
   const data=bgraImage(w,h,frames,kind),file=join(root,'in.raw');writeFileSync(file,data);
   const source=['-f','rawvideo','-pixel_format','bgra','-s',`${w}x${h}`,'-i',file];
   if(!randomPalette)for(const description of generators){
    const expected=native([...source,'-vf',description,'-f','rawvideo','-']).stdout;
    const generator=new PaletteGenerator(parsePalettegenOptions(description.split('=').slice(1).join('=')||null)),outputs:Uint8Array[]=[];
    for(let n=0;n<frames;n++){const palette=generator.push(bgraFrame(data,w,h,n));if(palette)outputs.push(palette.planes[0]!);}
    const last=generator.end();if(last)outputs.push(last.planes[0]!);
    expect(Buffer.concat(outputs),`${kind}/${w}x${h}/${description}`).toEqual(expected);generated++;
   }
   // Random palettes repeat colours and mix opaque, translucent and transparent entries (load_colormap's qsort ties).
   const palette=randomPalette?Uint8Array.from({length:1024},(_,i)=>i%4===3?[255,255,200,0,255][random()%5]!:(random()%6)*51):new Uint8Array(native([...source,'-vf','palettegen=max_colors=32','-f','rawvideo','-']).stdout);
   writeFileSync(join(root,'pal.raw'),palette);
   const paletteFrame:VideoFrameData={width:16,height:16,pixelFormat:'bgra',planes:[palette],linesizes:[64],pts:{value:0n,timeBase:{num:1n,den:25n}},metadata:{}};
   for(const description of users){
    const expected=native([...source,'-f','rawvideo','-pixel_format','bgra','-s','16x16','-i',join(root,'pal.raw'),'-lavfi','[0:v][1:v]paletteuse='+description,'-f','rawvideo','-']).stdout;
    const user=new PaletteUser(parsePaletteuseOptions(description)),outputs:Uint8Array[]=[];
    for(let n=0;n<frames;n++){const frame=user.apply(bgraFrame(data,w,h,n),paletteFrame);outputs.push(frame.planes[0]!,frame.planes[1]!);}
    expect(Buffer.concat(outputs),`${kind}/${w}x${h}/${randomPalette}/${description}`).toEqual(expected);used++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(generated).toBe(4*3*generators.length);expect(used).toBe(4*3*2*users.length);
},600000);
it('matches native palettegen through the timed backend on the actor (producer) and timed (pull) paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-palettegen-timed-'));let count=0;
 try{
  for(const [format,width,height] of [['rgb24',20,12],['yuv420p',8,6],['bgra',7,5],['gray',9,4],['rgba',6,6]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*3,width*height),files=new Map([['/in',input]]);writeFileSync(join(root,'in.raw'),input);
   const before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25'];
   for(const vf of ['palettegen','palettegen=stats_mode=single:max_colors=4','hflip,palettegen=max_colors=8:reserve_transparent=0','palettegen=stats_mode=diff:transparency_color=blue'])
    for(const [muxer,timing] of [['rawvideo',[]],['framecrc',[]],['framecrc',['-fps_mode','passthrough','-enc_time_base','filter']]] as const)for(const scheduler of ['producer','pull'] as const){
     const after=['-vf',vf,...timing,'-c:v','rawvideo','-bitexact','-f',muxer];
     const expected=native([...before,'-i',join(root,'in.raw'),...after,'-']).stdout,sink=collectingOutput();
     const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${format}/${vf}/${muxer}/${timing.join(' ')}/${scheduler}`;
     expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);expect(sink.committed,label).toBe(true);count++;
    }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(5*4*3*2);
},300000);
it('matches native paletteuse through the multi-input CLI (stream path) in rawvideo, framecrc, framemd5 and gif',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-paletteuse-cli-'));let count=0;
 try{
  for(const [format,width,height] of [['rgb24',20,12],['yuv420p',10,8],['bgra',7,5]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*3,width+height),before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];writeFileSync(join(root,'in.raw'),input);
   const full=native([...before,'-i',join(root,'in.raw'),'-vf','palettegen=max_colors=16','-f','rawvideo','-']).stdout,single=native([...before,'-i',join(root,'in.raw'),'-vf','palettegen=stats_mode=single:max_colors=8','-f','rawvideo','-']).stdout;
   writeFileSync(join(root,'full.raw'),full);writeFileSync(join(root,'single.raw'),single);
   const files=new Map([['/in',input],['/full',new Uint8Array(full)],['/single',new Uint8Array(single)]]);
   const palette=(path:string,rate='25')=>['-f','rawvideo','-pixel_format','bgra','-video_size','16x16','-framerate',rate,'-i',path];
   const cases:readonly (readonly [string,string,string])[]=[
    ['[0:v][1:v]paletteuse','full','25'],['[0:v][1:v]paletteuse=dither=bayer:bayer_scale=1','full','25'],['[0:v][1:v]paletteuse=dither=floyd_steinberg:diff_mode=rectangle','full','25'],
    ['[0:v]hflip[a];[a][1:v]paletteuse=dither=atkinson[out]','full','25'],['[0:v][1:v]paletteuse=new=1','single','25'],['[0:v][1:v]paletteuse=new=0:dither=none','single','25'],
    ['[0:v][1:v]paletteuse=new=1:dither=sierra2','single','10'],['[0:v][1:v]paletteuse=dither=heckbert','full','7'],
   ];
   for(const [graph,paletteName,rate] of cases)for(const muxer of ['rawvideo','framecrc','framemd5','gif']){
    const map=graph.endsWith('[out]')?['-map','[out]']:[],after=['-lavfi',graph,...map,'-bitexact','-f',muxer];
    const expected=native([...before,'-i',join(root,'in.raw'),...palette(join(root,paletteName+'.raw'),rate),...after,'-']).stdout,sink=collectingOutput();
    const result=await frontend(files,media(),()=>sink.output).exec(['-y',...before,'-i','/in',...palette('/'+paletteName,rate),...after,'/out']);const label=`${format}/${graph}/${paletteName}@${rate}/${muxer}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);expect(sink.committed,label).toBe(true);count++;
   }
   // The palette as the first file (pads bound by label) and a converted rawvideo output after the PAL8 link.
   for(const [args,edge] of [[[...palette(join(root,'full.raw')),...before,'-i',join(root,'in.raw'),'-lavfi','[1:v][0:v]paletteuse','-bitexact','-f','framecrc'],[...palette('/full'),...before,'-i','/in','-lavfi','[1:v][0:v]paletteuse','-bitexact','-f','framecrc']],
    [[...before,'-i',join(root,'in.raw'),...palette(join(root,'full.raw')),'-lavfi','[0:v][1:v]paletteuse','-pix_fmt','rgb24','-bitexact','-f','rawvideo'],[...before,'-i','/in',...palette('/full'),'-lavfi','[0:v][1:v]paletteuse','-pix_fmt','rgb24','-bitexact','-f','rawvideo']]] as const){
    const expected=native([...args,'-']).stdout,sink=collectingOutput(),result=await frontend(files,media(),()=>sink.output).exec(['-y',...edge,'/out']);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes())).toEqual(expected);count++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(3*(8*4+2));
},300000);
it('matches native paletteuse on the stream (replay) and graph (batch) frame APIs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-paletteuse-api-'));let count=0;
 try{
  for(const [format,width,height] of [['rgb24',9,7],['yuv444p',6,4],['bgra',5,5]] as const){
   const frameBytes=pixelLayout(format,width,height).bytes,input=pattern(frameBytes*3,width*7);writeFileSync(join(root,'in.raw'),input);
   const palette=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',join(root,'in.raw'),'-vf','palettegen=max_colors=12','-f','rawvideo','-']).stdout;writeFileSync(join(root,'pal.raw'),palette);
   const decode=(index:number)=>decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536});
   const paletteFrame=():VideoFrameData=>({width:16,height:16,pixelFormat:'bgra',planes:[new Uint8Array(palette)],linesizes:[64],pts:{value:0n,timeBase:{num:1n,den:25n}},metadata:{}});
   const main:ReplayVideoSource={geometry:{format,width,height},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decode(index);}}};}};
   const pal:ReplayVideoSource={geometry:{format:'bgra',width:16,height:16},timeBase:{num:1n,den:25n},open(){return {async *[Symbol.asyncIterator](){yield paletteFrame();}};}};
   for(const options of ['dither=sierra2_4a','dither=bayer:diff_mode=rectangle','dither=burkes:new=1']){
    const expected=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',join(root,'in.raw'),'-f','rawvideo','-pixel_format','bgra','-s','16x16','-i',join(root,'pal.raw'),'-lavfi',`[0:v][1:v]paletteuse=${options}`,'-f','rawvideo','-']).stdout;
    const execution=createReplayVideoExecution(`[m][p]paletteuse=${options}[out]`,[main,pal],[null],{maxFrameBytes:65536,maxStateBytes:1<<22,maxResidentBytes:1<<24,maxSourceTraversals:4},{arithmetic:'aarch64'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){expect(frame.pixelFormat).toBe('pal8');chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    expect(Buffer.concat(chunks),`stream/${format}/${options}`).toEqual(expected);expect(stamps).toEqual([0n,1n,2n]);count++;
    const plan=compileMultiInputVideoFilterGraph(`[m][p]paletteuse=${options}[out]`).plan([{format,width,height},{format:'bgra',width:16,height:16}],[null],{arithmetic:'aarch64'}),batches:Uint8Array[]=[];
    for(let index=0;index<3;index++){const [frame]=plan.applyBatch([decode(index),{...paletteFrame(),pts:{value:BigInt(index),timeBase:{num:1n,den:25n}}}],{maxFrameBytes:65536,maxStateBytes:1<<22,maxResidentBytes:1<<24});batches.push(...frame!.planes);expect(frame!.pts!.value).toBe(BigInt(index));}
    expect(Buffer.concat(batches),`graph/${format}/${options}`).toEqual(expected);count++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(3*3*2);
},120000);
it('fails like native for invalid palette options and geometry before opening any output, and refuses unported paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-palette-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('rgb24',8,6).bytes*2,3),palette=pattern(16*16*4,4),small=pattern(8*8*4,5),files=new Map([['/in',input],['/pal',palette],['/small',small]]);
  writeFileSync(join(root,'in.raw'),input);writeFileSync(join(root,'pal.raw'),palette);writeFileSync(join(root,'small.raw'),small);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','rgb24','-video_size','8x6','-framerate','25','-i',path],pal=(path:string,size='16x16')=>['-f','rawvideo','-pixel_format','bgra','-video_size',size,'-i',path];
  // Native statuses: ERANGE 222, EINVAL 234, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176.
  const cases:readonly (readonly [string,number,readonly string[],readonly string[],ExecutionBackend])[]=[
   ['palettegen max_colors',222,source('IN'),['-vf','palettegen=max_colors=1','-c:v','rawvideo','-f','framecrc','OUT'],timed('producer')],
   ['palettegen reserve slot',234,source('IN'),['-vf','palettegen=max_colors=2','-c:v','rawvideo','-f','framecrc','OUT'],timed('pull')],
   ['palettegen stats_mode',234,source('IN'),['-vf','palettegen=stats_mode=bogus','-c:v','rawvideo','-f','rawvideo','OUT'],timed('producer')],
   ['palettegen stats_mode range',222,source('IN'),['-vf','palettegen=stats_mode=3','-c:v','rawvideo','-f','rawvideo','OUT'],timed('pull')],
   ['palettegen unknown',8,source('IN'),['-vf','palettegen=foo=1','-c:v','rawvideo','-f','rawvideo','OUT'],timed('producer')],
   ['palettegen color',234,source('IN'),['-vf','palettegen=transparency_color=nocolor','-c:v','rawvideo','-f','rawvideo','OUT'],timed('pull')],
   ['palettegen boolean',234,source('IN'),['-vf','palettegen=reserve_transparent=2','-c:v','rawvideo','-f','rawvideo','OUT'],timed('producer')],
   ['palettegen timeline',176,source('IN'),['-vf','palettegen=enable=1','-c:v','rawvideo','-f','rawvideo','OUT'],timed('pull')],
   ['paletteuse dither',222,[...source('IN'),...pal('PAL')],['-lavfi','[0:v][1:v]paletteuse=dither=9','-f','rawvideo','OUT'],media()],
   ['paletteuse bayer_scale',222,[...source('IN'),...pal('PAL')],['-lavfi','[0:v][1:v]paletteuse=bayer_scale=6','-f','framecrc','OUT'],media()],
   ['paletteuse unknown',8,[...source('IN'),...pal('PAL')],['-lavfi','[0:v][1:v]paletteuse=bogus=1','-f','rawvideo','OUT'],media()],
   ['paletteuse new',234,[...source('IN'),...pal('PAL')],['-lavfi','[0:v][1:v]paletteuse=new=maybe','-f','rawvideo','OUT'],media()],
   ['paletteuse timeline',176,[...source('IN'),...pal('PAL')],['-lavfi','[0:v][1:v]paletteuse=enable=1','-f','gif','OUT'],media()],
   ['paletteuse palette size',234,[...source('IN'),...pal('SMALL','8x8')],['-lavfi','[0:v][1:v]paletteuse','-f','rawvideo','OUT'],media()],
  ];
  for(const [label,status,inputs,after,backend] of cases){
   const paths=(values:readonly string[],map:(name:string)=>string)=>values.map(value=>['IN','PAL','SMALL','OUT'].includes(value)?map(value):value);
   const expected=spawnSync(ffmpeg,['-y','-v','error',...paths(inputs,name=>join(root,name.toLowerCase()+'.raw')),...paths(after,()=>join(root,'out.bin'))],{timeout:10000});
   expect(expected.status,label).toBe(status);expect(existsSync(join(root,'out.bin'))?readFileSync(join(root,'out.bin')).length:0,label).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...paths(inputs,name=>'/'+name.toLowerCase()),...paths(after,()=>'/out')]);
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(status);expect(opened,label).toBe(0);count++;
  }
  // Explicit refusals (exit 1) before any output: palettegen on the media backend, paletteuse on the timed backend,
  // debug_kdtree, the one-pass split graph, a non-rawvideo palette input and option expressions.
  const refusals:readonly (readonly [readonly string[],ExecutionBackend,RegExp])[]=[
   [[...source('/in'),'-vf','palettegen','-f','rawvideo','/out'],media(),/palettegen is implemented only on the timed video backend/],
   [[...source('/in'),'-vf','palettegen','/out.png'],media(),/palettegen is implemented only on the timed video backend/],
   [[...source('/in'),'-filter_complex','[0:v]split[a][b];[b]palettegen[p];[a][p]paletteuse','/out.gif'],media(),/palettegen is implemented only on the timed video backend/],
   [[...source('/in'),...pal('/pal'),'-filter_complex','[0:v][1:v]paletteuse[o]','-map','[o]','-c:v','rawvideo','-f','rawvideo','/out'],timed('producer'),/not implemented/],
   [[...source('/in'),...pal('/pal'),'-lavfi','[0:v][1:v]paletteuse=debug_kdtree=/tree.dot','-f','rawvideo','/out'],media(),/debug_kdtree/],
   [[...source('/in'),'-i','/pal.png','-lavfi','[0:v][1:v]paletteuse','/out.gif'],media(),/./],
   [[...source('/in'),...pal('/pal'),'-lavfi','[0:v][1:v]paletteuse=dither=bayer+1','-f','rawvideo','/out'],media(),/Only numeric paletteuse dither values/],
  ];
  for(const [args,backend,message] of refusals){
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...args]);
   expect(result.exitCode,args.join(' ')).not.toBe(0);expect(opened,args.join(' ')).toBe(0);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(21);
},120000);
it('repeats the last main frame for palette frames after the main input ends, as framesync does',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-paletteuse-tail-'));let count=0;
 try{
  const main=pattern(10*8*3,11),palettes=pattern(16*16*4*3,12).map((value,index)=>index%4===3?255:value),files=new Map([['/m',main],['/p',palettes]]);writeFileSync(join(root,'m.raw'),main);writeFileSync(join(root,'p.raw'),palettes);
  for(const options of ['new=0','new=1:dither=none'])for(const muxer of ['framecrc','gif']){
   const args=(m:string,p:string)=>['-f','rawvideo','-pixel_format','rgb24','-s','10x8','-i',m,'-f','rawvideo','-pixel_format','bgra','-s','16x16','-i',p,'-lavfi',`[0:v][1:v]paletteuse=${options}`,'-bitexact','-f',muxer];
   const expected=native([...args(join(root,'m.raw'),join(root,'p.raw')),'-']).stdout,sink=collectingOutput(),result=await frontend(files,media(),()=>sink.output).exec(['-y',...args('/m','/p'),'/out']);
   expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),`${options}/${muxer}`).toEqual(expected);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(4);
},60000);
