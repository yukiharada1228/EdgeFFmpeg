import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {debandCouplingPixelFormats,debandExecutableFormats,debandOffsets,debandPixelFormats,debandVideoFrame,parseDebandOptions} from '../../packages/avfilter/src/video-ops/deband.js';
import type {DebandStep} from '../../packages/avfilter/src/video-ops/deband.js';
import {darwinSincosf,darwinSinf} from '../../packages/avfilter/src/showspectrum-libm.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=((i*7+index*91+seed)>>1)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const f=Math.fround;
/** Naive config_input tables and deband_8_c / deband_8_coupling_c: C-order float32 arithmetic (the reference's fused
 * x*12.9898f + y*78.233f, its libsystem_m sinf and sincosf), int clipping and integer averages. */
function naiveDeband(input:VideoFrameData,step:DebandStep):number[][]{
 const {width:W,height:H}=input,layout=pixelLayout(input.pixelFormat,W,H),xs:number[]=[],ys:number[]=[];
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){
  const r0=f(darwinSinf(f(fusedMultiplyAdd(x,f(12.9898),f(y*f(78.233)),24)))*f(43758.545)),r=f(r0-Math.floor(r0));
  const dir=step.direction<0?f(-step.direction):f(r*step.direction),dist=step.range<0?f(Math.abs(step.range)):Math.trunc(f(r*step.range));
  const [s,c]=darwinSincosf(dir);xs.push(Math.trunc(f(c*dist)));ys.push(Math.trunc(f(s*dist)));
 }
 const planes=layout.planes.length,thr=[0,1,2,3].map(p=>p<planes?Math.trunc(f(255*step.thresholds[p]!)):0);
 const clip=(v:number,hi:number)=>Math.min(Math.max(v,0),hi);
 const sample=(p:number,x:number,y:number)=>input.planes[p]![y*input.linesizes[p]!+x]!;
 const decide=(p:number,x:number,y:number,w:number,h:number)=>{
  const i=y*W+x,r=[sample(p,clip(x+xs[i]!,w),clip(y+ys[i]!,h)),sample(p,clip(x+xs[i]!,w),clip(y-ys[i]!,h)),sample(p,clip(x-xs[i]!,w),clip(y-ys[i]!,h)),sample(p,clip(x-xs[i]!,w),clip(y+ys[i]!,h))];
  const src=sample(p,x,y),avg=Math.floor((r[0]!+r[1]!+r[2]!+r[3]!)/4);
  return {src,avg,ok:step.blur?Math.abs(src-avg)<thr[p]!:r.every(v=>Math.abs(src-v)<thr[p]!)};
 };
 if(!step.coupling)return layout.planes.map((plane,p)=>{const out:number[]=[];for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){const d=decide(p,x,y,plane.width-1,plane.height-1);out.push(d.ok?d.avg:d.src);}return out;});
 const out=layout.planes.map(()=>[] as number[]);
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){const d=layout.planes.map((_,p)=>decide(p,x,y,W-1,H-1)),all=d.every(v=>v.ok);d.forEach((v,p)=>out[p]!.push(all?v.avg:v.src));}
 return out;
}
it('parses deband options: defaults, positionals, aliases, float32 storage, the range type and refusals',()=>{
 expect(parseDebandOptions(null)).toEqual({name:'deband',thresholds:[f(0.02),f(0.02),f(0.02),f(0.02)],range:16,direction:f(2*Math.PI),blur:true,coupling:false});expect(Object.isFrozen(parseDebandOptions(''))).toBe(true);
 expect(parseDebandOptions('0.1:0.2:0.3:0.4:-5:-1:0:1')).toEqual({name:'deband',thresholds:[f(0.1),f(0.2),f(0.3),f(0.4)],range:-5,direction:f(-1),blur:false,coupling:true});
 expect(parseDebandOptions('r=3:range=4:d=0.5:b=off:c=yes')).toMatchObject({range:4,direction:0.5,blur:false,coupling:true});
 expect(parseDebandOptions('1thr=max:2thr=min:range=-2147483648')).toMatchObject({thresholds:[0.5,f(0.00003),f(0.02),f(0.02)],range:-2147483648});
 for(const [text,message]of [['1thr=0.6',/Result too large/],['direction=7',/Result too large/],['blur=2',/Invalid argument/],['range=1e10',/Result too large/],['3thr=abc',/Invalid argument/],['foo=1',/Option not found/],['enable=1',/timeline/],['threads=2',/generic option/]] as const)expect(()=>parseDebandOptions(text),text).toThrow(message);
});
it('declares both native lists and runs the eight-bit members',()=>{
 expect(debandPixelFormats).toHaveLength(49);expect(debandPixelFormats.slice(0,9)).toEqual(['gray','gray9le','gray10le','gray12le','gray14le','gray16le','yuv444p','yuv422p','yuv420p']);
 expect(debandCouplingPixelFormats).toHaveLength(18);expect(debandExecutableFormats).toEqual(['gray','yuv444p','yuv422p','yuv420p','yuvj444p','yuvj422p','yuvj420p','yuva420p','gbrp']);
});
it('matches an independent restatement of config_input and the deband kernels on every executable layout',()=>{
 const texts=['','1thr=0.2:2thr=0.3:3thr=0.4:4thr=0.5','range=-3:direction=-1.1:1thr=0.5:2thr=0.5:3thr=0.5','blur=0:range=5:1thr=0.5:2thr=0.5:3thr=0.5','range=0','range=40:direction=0.3:1thr=0.3'];
 let checked=0;
 for(const pixelFormat of ['gray','yuv444p','yuv422p','yuv420p','yuva420p','gbrp'])for(const text of texts)for(const [width,height]of [[7,5],[12,9]] as const){
  const step=parseDebandOptions(text),input=frame(pixelFormat,width,height,width),output=debandVideoFrame(input,step,{maxFrameBytes:1<<16}),expected=naiveDeband(input,step);
  for(const [p,plane]of output.planes.entries())expect([...plane],`${pixelFormat}/${width}x${height}/${text}/plane ${p}`).toEqual(expected[p]);checked++;
 }
 for(const pixelFormat of ['yuv444p','gbrp'])for(const text of ['coupling=1','coupling=1:blur=0:1thr=0.5:2thr=0.5:3thr=0.5:r=-2']){
  const step=parseDebandOptions(text),input=frame(pixelFormat,9,7),output=debandVideoFrame(input,step,{maxFrameBytes:1<<16}),expected=naiveDeband(input,step);
  for(const [p,plane]of output.planes.entries())expect([...plane],`${pixelFormat}/${text}/plane ${p}`).toEqual(expected[p]);checked++;
 }
 expect(checked).toBe(6*texts.length*2+4);
 // direction < 0 fixes the angle at -direction and range < 0 the distance at -range, read through an unsigned conversion (2^31 for INT_MIN).
 const table=debandOffsets(3,2,-2147483648,-1),[sin,cos]=darwinSincosf(1);
 expect([...table.x]).toEqual(Array(6).fill(Math.trunc(f(cos*2147483648))));expect([...table.y]).toEqual(Array(6).fill(Math.trunc(f(sin*2147483648))));
});
it('rejects unsupported layouts, coupling formats, budgets, malformed storage and cancellation explicitly',()=>{
 const step=parseDebandOptions(null);
 for(const pixelFormat of ['rgb24','nv12','rgba','yuv420p10le'])expect(()=>debandVideoFrame(frame(pixelFormat,4,4),step,{maxFrameBytes:1<<12}),pixelFormat).toThrow(/not implemented|Unsupported video pixel format/);
 expect(()=>debandVideoFrame(frame('yuv420p',4,4),parseDebandOptions('coupling=1'),{maxFrameBytes:1<<12})).toThrow(/coupling=1 in pixel format yuv420p/);
 const src=frame('yuv420p',4,4);
 expect(()=>debandVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>debandVideoFrame({...src,planes:[]},step,{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>debandVideoFrame({...src,linesizes:[0,2,2]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>debandVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>debandVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans deband on every path, negotiates the coupling list and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('deband,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['deband','hflip']);expect(plan.stateBytes).toBe(0);
 expect(compileVideoFilterChain('deband=coupling=1').plan('yuv420p',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv444p'],['deband','yuv444p']]);
 expect(compileVideoFilterGraph('[0:v]deband[o]').plan({format:'gray',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gray');
 const actors=createFrameActors('deband',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['1thr','0.1'],['range','4'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('deband',command,argument),command).toThrow('deband runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('yuv420p',8,8)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.pixelFormat).toBe('yuv420p');}finally{actors.dispose();}
});
