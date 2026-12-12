import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorbalanceOperator,colorbalancePixelFormats,colorbalanceVideoFrame,parseColorbalanceOptions} from '../../packages/avfilter/src/video-ops/colorbalance.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed*13)&255;return {data,stride};});
 return {width,height,pixelFormat:pixelFormat as VideoFrameData['pixelFormat'],planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
};
const maps:Readonly<Record<string,readonly [number,number,number,number]>>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement of vf_colorbalance.c: direct float32 math per pixel, written from the C formulas. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorbalanceOptions>)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes),f=Math.fround;
 const clip=(v:number,lo:number,hi:number)=>v<lo?lo:v>hi?hi:v,lrintf=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>.5||d===.5&&fl%2!==0?fl+1:fl;};
 const component=(v:number,l:number,s:number,m:number,h:number)=>{
  const b=f(0.333),a=4,scale=f(0.7);
  const sw=f(clip(f(f(f(b-l)*a)+0.5),0,1)*scale),mw=f(f(clip(f(f(f(l-b)*a)+0.5),0,1)*clip(f(f(f(f(1-l)-b)*a)+0.5),0,1))*scale),hw=f(clip(f(f(f(f(l+b)-1)*a)+0.5),0,1)*scale);
  return clip(f(f(f(v+f(s*sw))+f(m*mw))+f(h*hw)),0,1);
 };
 const hfun=(n:number,h:number,s:number,l:number)=>{
  const a=f(s*Math.min(l,f(1-l))),k=f(n+f(h/30))%12;
  return clip(f(l-f(a*Math.max(Math.min(f(k-3),f(9-k),1),-1))),0,1);
 };
 const preserve=(r:number,g:number,b:number,l:number):readonly [number,number,number]=>{
  const mx=Math.max(r,g,b),mn=Math.min(r,g,b),l2=f(l*f(0.5));let h=0;
  if(r===g&&g===b)h=0;else if(mx===r)h=f(60*f(f(g-b)/f(mx-mn)));else if(mx===g)h=f(60*f(2+f(f(b-r)/f(mx-mn))));else if(mx===b)h=f(60*f(4+f(f(r-g)/f(mx-mn))));
  if(h<0)h=f(h+360);let s=0;if(!(mx===1||mn===0))s=f(f(mx-mn)/f(1-Math.abs(f(f(2*l2)-1))));
  return [hfun(0,h,s,l2),hfun(8,h,s,l2),hfun(4,h,s,l2)];
 };
 const mix=(ri:number,gi:number,bi:number)=>{
  const r=f(ri/255),g=f(gi/255),b=f(bi/255),l=f(Math.max(r,g,b)+Math.min(r,g,b));
  let rr=component(r,l,step.rs,step.rm,step.rh),gg=component(g,l,step.gs,step.gm,step.gh),bb=component(b,l,step.bs,step.bm,step.bh);
  if(step.pl)[rr,gg,bb]=preserve(rr,gg,bb,l);
  return [clip(lrintf(f(rr*255))|0,0,255),clip(lrintf(f(gg*255))|0,0,255),clip(lrintf(f(bb*255))|0,0,255)] as const;
 };
 const map=maps[input.pixelFormat];
 if(map){
  const [ro,go,bo,ao]=map,ha=ao>=0,plane=layout.planes[0]!,stride=input.linesizes[0]!,px=plane.rowBytes/input.width;
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const off=y*stride+x*px,[r,g,b]=mix(input.planes[0]![off+ro]!,input.planes[0]![off+go]!,input.planes[0]![off+bo]!);
   const dst=plane.offset+y*plane.rowBytes+x*px;
   out[dst+ro]=r;out[dst+go]=g;out[dst+bo]=b;if(ha)out[dst+ao]=input.planes[0]![off+ao]!;
  }
 }else{
  const [pG,pB,pR]=layout.planes,strideG=input.linesizes[0]!,strideB=input.linesizes[1]!,strideR=input.linesizes[2]!;
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const [r,g,b]=mix(input.planes[2]![y*strideR+x]!,input.planes[0]![y*strideG+x]!,input.planes[1]![y*strideB+x]!);
   out[pR!.offset+y*pR!.rowBytes+x]=r;out[pG!.offset+y*pG!.rowBytes+x]=g;out[pB!.offset+y*pB!.rowBytes+x]=b;
  }
 }
 return out;
};
it('parses defaults, shorthand, expressions, booleans and refusals',()=>{
 const d=parseColorbalanceOptions(null);
 expect(d).toEqual({name:'colorbalance',rs:0,gs:0,bs:0,rm:0,gm:0,bm:0,rh:0,gh:0,bh:0,pl:false});expect(Object.isFrozen(d)).toBe(true);
 const shorthand=parseColorbalanceOptions('0.1:-0.2:0.3:-0.1:0.2:-0.3:0.4:-0.4:0.5:1');
 expect(shorthand).toMatchObject({rs:Math.fround(0.1),gs:Math.fround(-0.2),bs:Math.fround(0.3),rm:Math.fround(-0.1),gm:Math.fround(0.2),bm:Math.fround(-0.3),rh:Math.fround(0.4),gh:Math.fround(-0.4),bh:Math.fround(0.5),pl:true});
 expect(parseColorbalanceOptions('rs=0.1+0.2').rs).toBeCloseTo(0.3,6);expect(parseColorbalanceOptions('bs=max/4').bs).toBe(0.25);expect(parseColorbalanceOptions('rh=none+0.5').rh).toBe(0.5);expect(parseColorbalanceOptions('gs=all').gs).toBe(-1);expect(parseColorbalanceOptions('rs=min').rs).toBe(-1);expect(parseColorbalanceOptions('rs=max').rs).toBe(1);expect(parseColorbalanceOptions('rs=default').rs).toBe(0);expect(parseColorbalanceOptions('pl=true').pl).toBe(true);expect(parseColorbalanceOptions('pl=off').pl).toBe(false);expect(parseColorbalanceOptions('rs=0.5*2').rs).toBe(1);
 for(const [options,message]of [['rs=2','Invalid colorbalance rs'],['rs=-1.5','Invalid colorbalance rs'],['rs=nan','Invalid colorbalance rs'],['rs=inf','Invalid colorbalance rs'],['pl=2','Invalid colorbalance pl'],['pl=default','Invalid colorbalance pl'],['foo=1','Unsupported colorbalance option'],['enable=1','timeline'],['threads=1','Unsupported colorbalance option'],['1:2:3:4:5:6:7:8:9:10:11','']] as const)expect(()=>parseColorbalanceOptions(options),options).toThrow(message);
 expect(colorbalancePixelFormats).toEqual('rgb24 bgr24 rgba bgra abgr argb 0bgr 0rgb rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le'.split(' '));expect(colorbalanceOperator.formats!(parseColorbalanceOptions(null))).toBe(colorbalancePixelFormats);expect(Object.isFrozen(colorbalancePixelFormats)).toBe(true);
 expect(videoOperator('colorbalance')).toBe(colorbalanceOperator);expect(colorbalanceOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorbalanceOperator.timeline).toBeUndefined();expect(colorbalanceOperator.geometryCommands).toBeUndefined();
});
it('runs the balance kernel like native on every executable layout',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,3]] as const){
  const input=frame(pixelFormat,width,height),layout=pixelLayout(pixelFormat,width,height);
  for(const options of ['', 'rs=0.2', 'gs=-0.3:bs=0.4', 'rm=0.5:gm=-0.5:bm=0.25', 'rh=0.9:gh=-0.9:bh=0.1', 'rs=0.1:gs=0.2:bs=-0.1:rm=-0.2:gm=0.3:bm=-0.3:rh=0.4:gh=-0.4:bh=0.5', 'rs=0.3:rm=-0.4:rh=0.2:pl=1', 'rm=0.6:bm=-0.6:pl=1', '0.1:-0.2:0.3:-0.1:0.2:-0.3:0.4:-0.4:0.5:0', 'rs=-1:gs=1:bs=-1:rm=1:gm=-1:bm=1:rh=-1:gh=1:bh=-1', 'rs=0.999:pl=true']){
   const step=parseColorbalanceOptions(options),actual=colorbalanceVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBe(1);
   const expected=naive(input,step);
   for(const [index,plane]of layout.planes.entries())expect([...actual.planes[index]!],[pixelFormat,options,index].join('/')).toEqual([...expected.subarray(plane.offset,plane.offset+plane.bytes)]);
  }
 }
});
it('identity settings pass every sample through and extreme gains saturate',()=>{
 const input=frame('rgba',6,4,3),step=parseColorbalanceOptions('');
 const actual=colorbalanceVideoFrame(input,step,{maxFrameBytes:1<<20});
 const layout=pixelLayout('rgba',6,4);
 for(let i=0;i<layout.bytes;i++)expect(actual.planes[0]![i]).toBe(input.planes[0]![i]);
 const boosted=colorbalanceVideoFrame(input,parseColorbalanceOptions('rs=1:rm=1:rh=1:gs=-1:gm=-1:gh=-1:bs=1:bm=1:bh=1'),{maxFrameBytes:1<<20});
 expect([...boosted.planes[0]!]).toEqual([...naive(input,parseColorbalanceOptions('rs=1:rm=1:rh=1:gs=-1:gm=-1:gh=-1:bs=1:bm=1:bh=1'))]);
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorbalanceOptions('');
 for(const pixelFormat of ['yuv420p','nv12','gray','0rgb','rgb0','rgba64le','gbrap','monow'])expect(()=>colorbalanceVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgba',3,2),planar=frame('gbrp',3,2);
 expect(()=>colorbalanceVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorbalanceVideoFrame({...src,planes:[],linesizes:[]},step,{maxFrameBytes:64})).toThrow();expect(()=>colorbalanceVideoFrame({...planar,planes:planar.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorbalanceVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorbalanceVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{name:'colorbalance',rs:2,gs:0,bs:0,rm:0,gm:0,bm:0,rh:0,gh:0,bh:0,pl:false},{name:'colorbalance',rs:0,gs:0,bs:0,rm:0,gm:0,bm:0,rh:0,gh:0,bh:0,pl:'yes' as never},{name:'colorbalance',rs:NaN,gs:0,bs:0,rm:0,gm:0,bm:0,rh:0,gh:0,bh:0,pl:false}])expect(()=>colorbalanceVideoFrame(src,bad as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid colorbalance settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorbalanceVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorbalance on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorbalance=rs=0.2:pl=1,hflip').plan('rgba',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['colorbalance','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('rgba',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(8*8*4);
 expect(compileVideoFilterChain('colorbalance').plan('yuv420p',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['colorbalance','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]colorbalance=rm=0.4[o]').plan({format:'gbrp',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gbrp');
 const actors=createFrameActors('colorbalance=gh=-0.3',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgba',width:8,height:8}}]});
 try{for(const [command,argument]of [['rs','0.5'],['pl','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorbalance',command,argument),command).toThrow('colorbalance runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(8*8*4);}finally{actors.dispose();}
});
