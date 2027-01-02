import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorcontrastOperator,colorcontrastPixelFormats,colorcontrastVideoFrame,parseColorcontrastOptions} from '../../packages/avfilter/src/video-ops/colorcontrast.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement of PROCESS(255.f) with the exact BigInt FMA at each fmadd/fmsub site of the reference build. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorcontrastOptions>)=>{
 const f=Math.fround,fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),eps=2**-23;
 const clamp=(v:number)=>Number.isNaN(v)||v<0?0:v>255?255:v,clip=(v:number)=>Number.isNaN(v)?0:Math.min(255,Math.max(0,Math.trunc(v)));
 const gm=f(step.gm*0.5),by=f(step.by*0.5),rc=f(step.rc*0.5),sum=f(f(step.gmw+step.byw)+step.rcw),scale=f(1/sum);
 const process=(r:number,g:number,b:number):readonly [number,number,number]=>{
  const gd=f(g-f(f(b+r)*0.5)),bd=f(b-f(f(r+g)*0.5)),rd=f(r-f(f(g+b)*0.5));
  const mix=(x0:number,x1:number,x2:number)=>clamp(f(fma(x2,step.rcw,fma(x0,step.gmw,f(x1*step.byw)))*scale));
  const ng=mix(fma(gd,gm,g),fma(-bd,by,g),fma(-rd,rc,g)),nb=mix(fma(-gd,gm,b),fma(bd,by,b),fma(-rd,rc,b)),nr=mix(fma(-gd,gm,r),fma(-bd,by,r),fma(rd,rc,r));
  const lf=f(f(Math.max(r,g,b)+Math.min(r,g,b))/f(f(Math.max(nr,ng,nb)+Math.min(nr,ng,nb))+eps));
  const lerp=(v0:number,v1:number)=>fma(f(v1-v0),step.preserve,v0);
  return [clip(lerp(nr,f(nr*lf))),clip(lerp(ng,f(ng*lf))),clip(lerp(nb,f(nb*lf)))];
 };
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(input.planes[index]!.subarray(y*input.linesizes[index]!,y*input.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);
 if(sum>eps){
  if(input.pixelFormat==='gbrp'){
   for(let i=0;i<input.width*input.height;i++){const [r,g,b]=process(out[layout.planes[2]!.offset+i]!,out[i]!,out[layout.planes[1]!.offset+i]!);out[i]=g;out[layout.planes[1]!.offset+i]=b;out[layout.planes[2]!.offset+i]=r;}
  }else{
   const [ro,go,bo]=maps[input.pixelFormat]!,bpp=layout.planes[0]!.rowBytes/input.width;
   for(let i=0;i<input.width*input.height;i++){const o=i*bpp,[r,g,b]=process(out[o+ro]!,out[o+go]!,out[o+bo]!);out[o+ro]=r;out[o+go]=g;out[o+bo]=b;}
  }
 }
 return layout.planes.map(p=>[...out.subarray(p.offset,p.offset+p.bytes)]);
};
it('parses defaults, shorthand, expressions, constants and refusals',()=>{
 const f=Math.fround;
 expect(parseColorcontrastOptions(null)).toEqual({name:'colorcontrast',rc:0,gm:0,by:0,rcw:0,gmw:0,byw:0,preserve:0});expect(Object.isFrozen(parseColorcontrastOptions(''))).toBe(true);
 expect(parseColorcontrastOptions('rc=0.5:gm=-0.25:by=1:rcw=0.3:gmw=0.6:byw=0.9:pl=0.7')).toMatchObject({rc:0.5,gm:-0.25,by:1,rcw:f(0.3),gmw:f(0.6),byw:f(0.9),preserve:f(0.7)});
 expect(parseColorcontrastOptions('0.4:-0.4:0.2:0.3:0.6:0.9:0.7')).toMatchObject({rc:f(0.4),gm:f(-0.4),by:f(0.2),rcw:f(0.3),gmw:f(0.6),byw:f(0.9),preserve:f(0.7)});
 expect(parseColorcontrastOptions('rc=min:rcw=max').rc).toBe(-1);expect(parseColorcontrastOptions('rcw=max').rcw).toBe(1);expect(parseColorcontrastOptions('pl=0.1+0.2').preserve).toBe(f(0.30000000000000004));
 for(const [options,message]of [['rc=1.5','rc'],['gm=-1.1','gm'],['by=abc','by'],['rcw=-0.1','rcw'],['gmw=2','gmw'],['byw=1.5','byw'],['pl=1.1','pl'],['foo=1','Unsupported colorcontrast option'],['enable=1','timeline'],['0:0:0:0:0:0:0:0','Missing filter option name']] as const)expect(()=>parseColorcontrastOptions(options),options).toThrow(message);
 expect(colorcontrastPixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le rgb48le bgr48le rgba64le bgra64le'.split(' '));expect(colorcontrastOperator.formats!(parseColorcontrastOptions(null))).toBe(colorcontrastPixelFormats);
 expect(videoOperator('colorcontrast')).toBe(colorcontrastOperator);expect(colorcontrastOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorcontrastOperator.timeline).toBeUndefined();expect(colorcontrastOperator.refusesCommands).toBe(true);
});
it('runs PROCESS like the independent restatement on every executable layout, passing through when the weights vanish',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,2],[1,1]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['','rc=0.5:rcw=1','gm=-1:gmw=1:pl=1','rc=1:gm=-1:by=1:rcw=1:gmw=1:byw=1','rc=-0.3:gm=0.6:by=-0.8:rcw=0.2:gmw=0.5:byw=0.9:pl=0.4','rc=1:rcw=0.00000005','by=0.7:byw=0.3:pl=0.5'] as const){
   const step=parseColorcontrastOptions(options),actual=colorcontrastVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,width,height,options].join('/')).toEqual(naive(input,step));
  }
 }
 const input=frame('rgba',3,2,5),tight=pixelLayout('rgba',3,2);
 expect(colorcontrastVideoFrame(input,parseColorcontrastOptions('rc=1:rcw=0.00000005'),{maxFrameBytes:64}).planes[0]).toEqual(Uint8Array.from({length:tight.bytes},(_,i)=>input.planes[0]![Math.floor(i/12)*input.linesizes[0]!+i%12]!));
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorcontrastOptions('rc=0.5:rcw=1');
 for(const pixelFormat of ['gray','yuv420p','nv12','rgb48le','0rgb','rgb0','gbrap','gbrp10le'])expect(()=>colorcontrastVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('gbrp',3,2);
 expect(()=>colorcontrastVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorcontrastVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorcontrastVideoFrame({...src,linesizes:[3,0,3]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorcontrastVideoFrame({...src,pts:{value:0n,timeBase:{num:1n,den:0n}}},step,{maxFrameBytes:64})).toThrow('time base');
 expect(()=>colorcontrastVideoFrame(src,{...step,rcw:2},{maxFrameBytes:64})).toThrow('Invalid colorcontrast settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorcontrastVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorcontrast on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorcontrast=rc=0.5:rcw=1,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','colorcontrast','hflip']);expect(plan.stateBytes).toBe(0);
 expect(plan.apply(frame('yuv420p',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0}).planes[0]).toHaveLength(192);
 expect(compileVideoFilterChain('colorcontrast').plan('gbrp',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['colorcontrast','gbrp']]);
 expect(compileVideoFilterGraph('[0:v]colorcontrast=gm=1:gmw=1[o]').plan({format:'yuva420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('argb');
 const actors=createFrameActors('colorcontrast=rc=0.5:rcw=1',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['rc','1'],['rcw','0.5'],['pl','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorcontrast',command,argument),command).toThrow('colorcontrast runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('rgb24',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(192);}finally{actors.dispose();}
});
