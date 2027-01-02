import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {vibranceOperator,vibrancePixelFormats,vibranceVideoFrame,parseVibranceOptions} from '../../packages/avfilter/src/video-ops/vibrance.js';
import {fma32} from '../../packages/avfilter/src/video-ops/color-adjust.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement of vibrance_slice8/8p with the exact BigInt FMA for every fmadd site of the reference build. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseVibranceOptions>)=>{
 const f=Math.fround,fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),alt=step.alternate?1:-1,scale=f(1/255);
 const clip=(v:number)=>Number.isNaN(v)?0:Math.min(255,Math.max(0,Math.trunc(Math.max(-2147483648,Math.min(2147483647,v)))));
 const gint=f(step.intensity*step.gbal),bint=f(step.intensity*step.bbal),rint=f(step.intensity*step.rbal);
 const sg=alt*(gint>0?1:-1),sb=alt*(bint>0?1:-1),sr=alt*(rint>0?1:-1);
 const process=(R:number,G:number,B:number):readonly [number,number,number]=>{
  const g=f(G*scale),b=f(B*scale),r=f(R*scale),sat=f(Math.max(r,g,b)-Math.min(r,g,b));
  const luma=fma(b,step.blum,fma(g,step.glum,f(r*step.rlum)));
  const cg=fma(gint,fma(-sg,sat,1),1),cb=fma(bint,fma(-sb,sat,1),1),cr=fma(rint,fma(-sr,sat,1),1);
  return [clip(f(fma(f(r-luma),cr,luma)*255)),clip(f(fma(f(g-luma),cg,luma)*255)),clip(f(fma(f(b-luma),cb,luma)*255))];
 };
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 if(input.pixelFormat==='gbrp'){
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const [r,g,b]=process(input.planes[2]![y*input.linesizes[2]!+x]!,input.planes[0]![y*input.linesizes[0]!+x]!,input.planes[1]![y*input.linesizes[1]!+x]!);
   out[layout.planes[0]!.offset+y*input.width+x]=g;out[layout.planes[1]!.offset+y*input.width+x]=b;out[layout.planes[2]!.offset+y*input.width+x]=r;
  }
  return layout.planes.map(p=>[...out.subarray(p.offset,p.offset+p.bytes)]);
 }
 const [ro,go,bo,ao]=maps[input.pixelFormat]!,bpp=layout.planes[0]!.rowBytes/input.width,src=input.planes[0]!,stride=input.linesizes[0]!;
 for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
  const s=y*stride+x*bpp,o=y*layout.planes[0]!.rowBytes+x*bpp,[r,g,b]=process(src[s+ro]!,src[s+go]!,src[s+bo]!);
  out[o+ro]=r;out[o+go]=g;out[o+bo]=b;if(bpp===4)out[o+ao]=src[s+ao]!;
 }
 return [[...out]];
};
it('parses defaults, shorthand, expressions, booleans, constants and refusals',()=>{
 const f=Math.fround;
 expect(parseVibranceOptions(null)).toEqual({name:'vibrance',intensity:0,rbal:1,gbal:1,bbal:1,rlum:f(0.212656),glum:f(0.715158),blum:f(0.072186),alternate:false});expect(Object.isFrozen(parseVibranceOptions(''))).toBe(true);
 expect(parseVibranceOptions('intensity=0.5:rbal=2:gbal=-3:bbal=0.5:rlum=0.3:glum=0.6:blum=0.1:alternate=1')).toMatchObject({intensity:0.5,rbal:2,gbal:-3,bbal:0.5,rlum:f(0.3),glum:f(0.6),blum:f(0.1),alternate:true});
 expect(parseVibranceOptions('0.7:1:2:3:0.2:0.7:0.1:yes')).toMatchObject({intensity:f(0.7),rbal:1,gbal:2,bbal:3,rlum:f(0.2),glum:f(0.7),blum:f(0.1),alternate:true});
 expect(parseVibranceOptions('intensity=min:gbal=max').intensity).toBe(-2);expect(parseVibranceOptions('gbal=max').gbal).toBe(10);expect(parseVibranceOptions('intensity=0.1+0.2').intensity).toBe(f(0.30000000000000004));
 expect(parseVibranceOptions('alternate=false').alternate).toBe(false);expect(parseVibranceOptions('alternate=ON').alternate).toBe(true);
 for(const [options,message]of [['intensity=2.1','intensity'],['intensity=abc','intensity'],['rbal=-11','rbal'],['bbal=10.5','bbal'],['rlum=-0.1','rlum'],['blum=1.01','blum'],['alternate=2','alternate'],['alternate=maybe','alternate'],['foo=1','Unsupported vibrance option'],['enable=1','timeline'],['1:1:1:1:0.2:0.7:0.1:1:9','Missing filter option name']] as const)expect(()=>parseVibranceOptions(options),options).toThrow(message);
 expect(vibrancePixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le rgb48le bgr48le rgba64le bgra64le'.split(' '));expect(vibranceOperator.formats!(parseVibranceOptions(null))).toBe(vibrancePixelFormats);expect(Object.isFrozen(vibrancePixelFormats)).toBe(true);
 expect(videoOperator('vibrance')).toBe(vibranceOperator);expect(vibranceOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(vibranceOperator.timeline).toBeUndefined();expect(vibranceOperator.refusesCommands).toBe(true);
});
it('fma32 agrees with the exact integer FMA on binary32 operands, including midpoint and non-finite cases',()=>{
 const f=Math.fround;let seed=12345;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
 const random=()=>f((next()/2**32-0.5)*2**((next()%40)-20));
 for(let i=0;i<20000;i++){const a=random(),b=random(),c=random();expect(fma32(a,b,c),`${a}*${b}+${c}`).toBe(fusedMultiplyAdd(a,b,c,24));}
 // 24929*673 = 2^24+1: the product is the binary32 midpoint 1+2^-24, and the 2^-60 addend only survives the single rounding.
 expect(fma32(24929*2**-12,673*2**-12,2**-60)).toBe(1+2**-23);expect(fma32(24929*2**-12,673*2**-12,-(2**-60))).toBe(1);expect(Math.fround(24929*2**-12*673*2**-12+2**-60)).toBe(1);
 const a=f(1+2**-12),b=f(1+2**-12),c=f(-(2**-24));expect(fma32(a,b,c)).toBe(fusedMultiplyAdd(a,b,c,24));
 expect(fma32(1,1,2**-24)).toBe(1);expect(fma32(1,1+2**-23,2**-24)).toBe(fusedMultiplyAdd(1,f(1+2**-23),2**-24,24));
 expect(fma32(Infinity,1,1)).toBe(Infinity);expect(fma32(Infinity,0,1)).toBeNaN();expect(fma32(f(3e38),10,0)).toBe(Infinity);
});
it('runs the vibrance kernel like the independent restatement on every executable layout',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,2],[1,1]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['','intensity=0.5','intensity=-2:alternate=1','intensity=2:rbal=-10:gbal=10:bbal=0','intensity=1.3:rlum=1:glum=1:blum=1','intensity=-0.7:rbal=3:glum=0'] as const){
   const step=parseVibranceOptions(options),actual=vibranceVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,width,height,options].join('/')).toEqual(naive(input,step));
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseVibranceOptions('intensity=1');
 for(const pixelFormat of ['gray','yuv420p','nv12','rgb48le','rgba64le','0rgb','rgb0','gbrap','gbrp10le'])expect(()=>vibranceVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgb24',3,2);
 expect(()=>vibranceVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>vibranceVideoFrame({...src,planes:src.planes.slice(0,0)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>vibranceVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>vibranceVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 expect(()=>vibranceVideoFrame(src,{...step,intensity:3},{maxFrameBytes:64})).toThrow('Invalid vibrance settings');expect(()=>vibranceVideoFrame(src,{...step,glum:Number.NaN},{maxFrameBytes:64})).toThrow('Invalid vibrance settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>vibranceVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans vibrance on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('vibrance=intensity=0.8,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','vibrance','hflip']);expect(plan.stateBytes).toBe(0);
 const output=plan.apply(frame('yuv420p',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(192);
 expect(compileVideoFilterChain('vibrance').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['vibrance','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]vibrance=intensity=1[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('rgb24');
 const actors=createFrameActors('vibrance=intensity=0.8',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['intensity','1'],['rbal','2'],['alternate','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('vibrance',command,argument),command).toThrow('vibrance runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('rgb24',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(192);}finally{actors.dispose();}
});
