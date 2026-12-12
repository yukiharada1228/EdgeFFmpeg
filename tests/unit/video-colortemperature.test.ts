import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colortemperatureOperator,colortemperaturePixelFormats,colortemperatureVideoFrame,parseColortemperatureOptions} from '../../packages/avfilter/src/video-ops/colortemperature.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement of kelvin2rgb + PROCESS: the C multiply-subtract pairs and lerpf's
 * multiply-add are fmadd sites on the reference build, modelled with fusedMultiplyAdd. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColortemperatureOptions>)=>{
 const f=Math.fround,sat=(v:number)=>v>1?1:v<0?0:v,kelvin=f(step.temperature/100);
 const KR=f(0.39008157876901960784),KG1=f(0.63184144378862745098),KR2=f(1.29293618606274509804),KR3=f(-0.1332047592),KG2=f(1.12989086089529411765),KG3=f(-0.0755148492),KB=f(0.54320678911019607843),KB2=f(1.19625408914);
 const color:[number,number,number]=[0,0,0];
 if(kelvin<=66){color[0]=1;color[1]=sat(fusedMultiplyAdd(KR,f(Math.log(kelvin)),-KG1,24));}
 else{const t=Math.max(f(kelvin-60),0);color[0]=sat(f(KR2*f(Math.pow(t,KR3))));color[1]=sat(f(KG2*f(Math.pow(t,KG3))));}
 if(kelvin>=66)color[2]=1;else if(kelvin<=19)color[2]=0;else color[2]=sat(fusedMultiplyAdd(KB,f(Math.log(f(kelvin-10))),-KB2,24));
 const lerp=(v0:number,v1:number,a:number)=>fusedMultiplyAdd(f(v1-v0),a,v0,24),EPS=f(1.1920928955078125e-7);
 const clip=(v:number)=>{if(!Number.isFinite(v)||v>=2147483648||v<=-2147483649)return 0;const t=Math.trunc(v);return t<0?0:t>255?255:t;};
 const process=(r:number,g:number,b:number):readonly [number,number,number]=>{
  let nr=f(r*color[0]),ng=f(g*color[1]),nb=f(b*color[2]);
  nr=lerp(r,nr,step.mix);ng=lerp(g,ng,step.mix);nb=lerp(b,nb,step.mix);
  const l0=f(f(Math.max(r,g,b)+Math.min(r,g,b))+EPS),l1=f(f(Math.max(nr,ng,nb)+Math.min(nr,ng,nb))+EPS),l=f(l0/l1);
  const r2=f(nr*l),g2=f(ng*l),b2=f(nb*l);
  return [lerp(nr,r2,step.preserve),lerp(ng,g2,step.preserve),lerp(nb,b2,step.preserve)];
 };
 const layout=pixelLayout(input.pixelFormat,input.width,input.height);
 if(input.pixelFormat==='gbrp'){
  const out=new Uint8Array(layout.bytes);
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const [nr,ng,nb]=process(input.planes[2]![y*input.linesizes[2]!+x]!,input.planes[0]![y*input.linesizes[0]!+x]!,input.planes[1]![y*input.linesizes[1]!+x]!);
   out[layout.planes[0]!.offset+y*layout.planes[0]!.rowBytes+x]=clip(ng);out[layout.planes[1]!.offset+y*layout.planes[1]!.rowBytes+x]=clip(nb);out[layout.planes[2]!.offset+y*layout.planes[2]!.rowBytes+x]=clip(nr);
  }
  return out;
 }
 const map=maps[input.pixelFormat]!,[ro,go,bo,ao]=map,stride=input.linesizes[0]!,out=new Uint8Array(layout.bytes),bpp=layout.planes[0]!.rowBytes/input.width;
 for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
  const base=y*stride+x*bpp,o=y*layout.planes[0]!.rowBytes+x*bpp,[nr,ng,nb]=process(input.planes[0]![base+ro]!,input.planes[0]![base+go]!,input.planes[0]![base+bo]!);
  out[o+ro]=clip(nr);out[o+go]=clip(ng);out[o+bo]=clip(nb);if(bpp===4)out[o+ao]=input.planes[0]![base+ao]!;
 }
 return out;
};
it('parses defaults, shorthand, expressions, constants and refusals',()=>{
 expect(parseColortemperatureOptions(null)).toEqual({name:'colortemperature',temperature:6500,mix:1,preserve:0});expect(Object.isFrozen(parseColortemperatureOptions(''))).toBe(true);
 expect(parseColortemperatureOptions('temperature=2000:mix=0.5:pl=0.25')).toMatchObject({temperature:2000,mix:0.5,preserve:0.25});
 expect(parseColortemperatureOptions('2000').temperature).toBe(2000);expect(parseColortemperatureOptions('2000:0.5:0.25')).toMatchObject({temperature:2000,mix:0.5,preserve:0.25});
 expect(parseColortemperatureOptions('temperature=min')).toMatchObject({temperature:1000});expect(parseColortemperatureOptions('temperature=max+0')).toMatchObject({temperature:40000});expect(parseColortemperatureOptions('mix=0.1+0.2').mix).toBe(Math.fround(0.30000001192092896));
 expect(parseColortemperatureOptions('pl=1e-1').preserve).toBe(Math.fround(0.1));expect(parseColortemperatureOptions('temperature=1024').temperature).toBe(1024);
 for(const [options,message]of [['temperature=999','temperature'],['temperature=40001','temperature'],['temperature=abc','temperature'],['mix=-0.1','mix'],['mix=1.1','mix'],['pl=2','pl'],['foo=1','Unsupported colortemperature option'],['enable=1','timeline'],['1:2:3:4','Missing filter option name']] as const)expect(()=>parseColortemperatureOptions(options),options).toThrow(message);
 expect(colortemperaturePixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le gbrpf32le gbrapf32le rgb48le bgr48le rgba64le bgra64le'.split(' '));expect(colortemperatureOperator.formats!(parseColortemperatureOptions(null))).toBe(colortemperaturePixelFormats);expect(Object.isFrozen(colortemperaturePixelFormats)).toBe(true);
 expect(videoOperator('colortemperature')).toBe(colortemperatureOperator);expect(colortemperatureOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colortemperatureOperator.timeline).toBeUndefined();expect(colortemperatureOperator.geometryCommands).toBeUndefined();
});
it('runs the kelvin tint kernel like native on every executable layout',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,2]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['','temperature=2000:mix=0.8:pl=1','temperature=40000','temperature=1000:mix=0.3','temperature=6500:mix=0','temperature=3200:pl=0.5','temperature=15000:mix=0.7:pl=0.2'] as const){
   const step=parseColortemperatureOptions(options),actual=colortemperatureVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBeUndefined();
   const expected=naive(input,step);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,options].join('/')).toEqual(naivePlanes(expected,pixelFormat,width,height));
  }
 }
});
const naivePlanes=(flat:Uint8Array,pixelFormat:string,width:number,height:number)=>{
 const layout=pixelLayout(pixelFormat,width,height);
 if(pixelFormat==='gbrp')return layout.planes.map(p=>[...flat.subarray(p.offset,p.offset+p.bytes)]);
 return layout.planes.map(p=>[...flat.subarray(p.offset,p.offset+p.bytes)]);
};
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColortemperatureOptions('temperature=2000');
 for(const pixelFormat of ['gray','yuv420p','nv12','rgb48le','rgba64le','0rgb','rgb0','gbrap','gbrp10le','gbrpf32le'])expect(()=>colortemperatureVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgb24',3,2);
 expect(()=>colortemperatureVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colortemperatureVideoFrame({...src,planes:src.planes.slice(0,0)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colortemperatureVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colortemperatureVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colortemperatureVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colortemperature on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colortemperature=temperature=3200,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','colortemperature','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('yuv420p',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(192);
 expect(compileVideoFilterChain('colortemperature').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['colortemperature','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]colortemperature=pl=0.5[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('rgb24');
 const actors=createFrameActors('colortemperature=temperature=3200',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['temperature','2000'],['mix','0.5'],['pl','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colortemperature',command,argument),command).toThrow('colortemperature runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('rgb24',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(192);}finally{actors.dispose();}
});
