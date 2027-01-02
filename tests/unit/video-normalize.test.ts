import {expect,it} from 'vitest';
import {compileVideoFilterChain,planTimedVideoGraph,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {createNormalizeState,normalizeExecutableFormats,normalizeOperator,normalizePixelFormats,parseNormalizeOptions} from '../../packages/avfilter/src/video-ops/normalize.js';
import {colorNames,nativeColorOption} from '../../packages/avfilter/src/video-ops/native-options.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7,spread=1):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5+seed)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=40+Math.floor((state>>>24)*spread/2)+index*9;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const offsets:Record<string,readonly [number,number,number,number,number]>={rgb24:[0,1,2,-1,3],bgr24:[2,1,0,-1,3],rgba:[0,1,2,3,4],bgra:[2,1,0,3,4],argb:[1,2,3,0,4],abgr:[3,2,1,0,4]};
/** Independent restatement of normalize(): per-channel min/max, the rolling sums, the linked range, and a lookup table per
 * channel. float32 rounding via Math.fround; each contracted a*x + round(b*y) is evaluated exactly in binary64 (the product
 * of two float32 values is exact there and the sums stay within 53 bits here) and rounded once. */
function naiveState(step:ReturnType<typeof parseNormalizeOptions>){
 const f=Math.fround,fma=(a:number,b:number,c:number)=>f(a*b+c),history:number[][]=[[],[],[],[],[],[]];
 return (input:VideoFrameData):number[][]=>{
  const planar=input.pixelFormat==='gbrp',map=offsets[input.pixelFormat];
  const sample=(c:number,x:number,y:number)=>planar?input.planes[[2,0,1][c]!]![y*input.linesizes[[2,0,1][c]!]!+x]!:input.planes[0]![y*input.linesizes[0]!+x*map![4]+map![c]!]!;
  const mins=[0,1,2].map(c=>{let v=255;for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++)v=Math.min(v,sample(c,x,y));return v;});
  const maxs=[0,1,2].map(c=>{let v=0;for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++)v=Math.max(v,sample(c,x,y));return v;});
  const window=step.smoothing+1;
  for(let c=0;c<3;c++){history[c*2]!.push(mins[c]!);history[c*2+1]!.push(maxs[c]!);if(history[c*2]!.length>window){history[c*2]!.shift();history[c*2+1]!.shift();}}
  const smooth=(values:number[])=>f(f(values.reduce((a,b)=>a+b,0))/f(values.length));
  const minS=[0,1,2].map(c=>smooth(history[c*2]!)),maxS=[0,1,2].map(c=>smooth(history[c*2+1]!));
  const rgbMin=Math.min(...minS),rgbMax=Math.max(...maxS),ind=step.independence,str=step.strength,one=(v:number)=>f(1-v);
  const luts=[0,1,2].map(c=>{
   const lo=fma(minS[c]!,ind,f(rgbMin*one(ind))),hi=fma(maxS[c]!,ind,f(rgbMax*one(ind)));
   const black=step.blackpt[c]!+(step.blackpt[c]!&1),white=step.whitept[c]!+(step.whitept[c]!&1);
   const outLo=fma(black,str,f(one(str)*mins[c]!)),outHi=fma(white,str,f(one(str)*maxs[c]!));
   const lut=new Map<number,number>();
   for(let v=mins[c]!;v<=maxs[c]!;v++){
    if(lo===hi){lut.set(v,Math.trunc(outLo)&255);continue;}// uint16 lut entry stored into a uint8 sample
    const scale=f(f(outHi-outLo)/f(hi-lo)),value=Math.trunc(f(fma(f(v-lo),scale,outLo)+0.5));
    lut.set(v,Math.max(0,Math.min(255,value)));
   }
   return lut;
  });
  const layout=pixelLayout(input.pixelFormat,input.width,input.height);
  if(planar)return [1,2,0].map((c,p)=>{const plane=layout.planes[p]!;return Array.from({length:plane.bytes},(_,i)=>luts[c]!.get(input.planes[p]![Math.floor(i/plane.rowBytes)*input.linesizes[p]!+i%plane.rowBytes]!)!);});
  const rowBytes=layout.planes[0]!.rowBytes;
  return [Array.from({length:layout.bytes},(_,i)=>{const y=Math.floor(i/rowBytes),x=Math.floor((i%rowBytes)/map![4]),k=i%rowBytes%map![4],c=map!.slice(0,3).indexOf(k),value=input.planes[0]![y*input.linesizes[0]!+x*map![4]+k]!;return c<0?value:luts[c]!.get(value)!;})];
 };
}
it('parses normalize options like native, including av_parse_color names, hex forms and alpha suffixes',()=>{
 expect(parseNormalizeOptions(null)).toEqual({name:'normalize',blackpt:[0,0,0],whitept:[255,255,255],smoothing:0,independence:1,strength:1});expect(Object.isFrozen(parseNormalizeOptions(''))).toBe(true);
 expect(parseNormalizeOptions('red:0x00ff00:3:0.5:0.25')).toMatchObject({blackpt:[255,0,0],whitept:[0,255,0],smoothing:3,independence:0.5,strength:0.25});
 expect(parseNormalizeOptions('blackpt=DarkOrange@0.5:whitept=#80402010').blackpt).toEqual([255,140,0]);expect(parseNormalizeOptions('whitept=#80402010').whitept).toEqual([128,64,32]);
 expect(parseNormalizeOptions('smoothing=max').smoothing).toBe(268435455);expect(parseNormalizeOptions('independence=0.1').independence).toBe(Math.fround(0.1));expect(parseNormalizeOptions('strength=1/3').strength).toBe(Math.fround(1/3));
 // av_parse_color corner cases: strtoul's sign and 0x prefix inside the hex body, a bare hex body, case-insensitive names.
 const colors:readonly (readonly [string,readonly number[]])[]=[['#0x1234',[0,18,52,255]],['#-12345',[254,220,187,255]],['abcdef',[171,205,239,255]],['0xABCDEF01',[171,205,239,1]],['wHiTe',[255,255,255,255]],['red@0x80',[255,0,0,128]],['red@.5',[255,0,0,127]],['red@1',[255,0,0,255]],['red@nan',[255,0,0,0]],['red@ 0.25',[255,0,0,63]],['#  1234',[0,18,52,255]]];
 for(const [text,rgba]of colors)expect(nativeColorOption('normalize','blackpt',text),text).toEqual(rgba);
 const sorted=colorNames.map(([name])=>name);expect(sorted).toHaveLength(140);expect([...sorted].sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:1)).toEqual(sorted);
 for(const [name,rgb]of colorNames)expect(nativeColorOption('normalize','whitept',name.toUpperCase()).slice(0,3)).toEqual([rgb>>>16,rgb>>>8&255,rgb&255]);
 const failures:readonly (readonly [string,string,number])[]=[
  ['blackpt=xyz',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],['whitept=#12345',"Error applying option 'whitept' to filter 'normalize': Invalid argument",234],
  ['blackpt=red@1.5',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],['blackpt=red@0x100',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],
  ['blackpt=red@0x1p-1',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],['blackpt=red@',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],['blackpt=0x12345g',"Error applying option 'blackpt' to filter 'normalize': Invalid argument",234],
  ['smoothing=-1',"Error applying option 'smoothing' to filter 'normalize': Result too large",222],['smoothing=268435456',"Error applying option 'smoothing' to filter 'normalize': Result too large",222],
  ['independence=2',"Error applying option 'independence' to filter 'normalize': Result too large",222],['strength=x',"Error applying option 'strength' to filter 'normalize': Invalid argument",234],
  ['foo=1',"Error applying option 'foo' to filter 'normalize': Option not found",8],['1:2:3:4:5:6',"No option name near '6'",234],
  ['enable=1','Normalize timeline expressions are not implemented',1],['blackpt=random','Random normalize blackpt colors are not implemented',1],['extra_hw_frames=1','normalize generic option extra_hw_frames is not implemented',1],
 ];
 for(const [options,message,status]of failures){let error:unknown;try{parseNormalizeOptions(options);}catch(caught){error=caught;}expect(error,options).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).message,options).toBe(message);expect((error as VideoFilterParseError).exitCode,options).toBe(status);}
 expect(normalizePixelFormats).toHaveLength(24);expect(normalizeExecutableFormats).toEqual(['rgb24','bgr24','argb','rgba','abgr','bgra','gbrp']);
 expect(videoOperator('normalize')).toBe(normalizeOperator);expect(normalizeOperator.paths).toEqual(['actor','timed']);expect(normalizeOperator.refusesCommands).toBe(true);expect(normalizeOperator.frame).toBeUndefined();expect(normalizeOperator.formats!(parseNormalizeOptions(null))).toBe(normalizePixelFormats);
});
it('normalizes like an independent restatement across frames, smoothing windows, links and strengths',()=>{
 let checked=0;
 for(const pixelFormat of normalizeExecutableFormats)for(const options of ['','smoothing=2','smoothing=5:independence=0.3:strength=0.8','blackpt=#203040:whitept=red:independence=0','independence=0.9999999:strength=0.5','blackpt=white:whitept=black:smoothing=1','strength=0']){
  const step=parseNormalizeOptions(options),state=createNormalizeState(step),naive=naiveState(step);
  for(let n=0;n<8;n++){
   const input=frame(pixelFormat,[7,4,1][n%3]!,[5,3,1][n%3]!,n*13+options.length,n%4===3?0:1+n%2),actual=state.frame(input,{maxFrameBytes:1<<16});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
   expect(actual.planes.map(plane=>[...plane]),`${pixelFormat}/${options}/${n}`).toEqual(naive(input));checked++;
  }
 }
 expect(checked).toBe(7*7*8);
 expect(createNormalizeState(parseNormalizeOptions('smoothing=9')).stateBytes).toBe(128+10*12+1536);
});
it('rejects unsupported formats, history and frame budgets, malformed storage and cancellation explicitly',()=>{
 const state=()=>createNormalizeState(parseNormalizeOptions(null));
 for(const pixelFormat of ['gray','yuv420p','rgb0','0rgb','nv12'])expect(()=>state().frame(frame(pixelFormat,4,4),{maxFrameBytes:1<<12}),pixelFormat).toThrow('is not supported');
 expect(()=>createNormalizeState(parseNormalizeOptions('smoothing=1000')).frame(frame('rgb24',2,2),{maxFrameBytes:1<<12,maxStateBytes:10000})).toThrow('history exceeds state limit');
 expect(()=>createNormalizeState(parseNormalizeOptions('smoothing=268435455')).frame(frame('rgb24',2,2),{maxFrameBytes:1<<20})).toThrow('history exceeds state limit');
 const source=frame('rgb24',3,2);
 expect(()=>state().frame(source,{maxFrameBytes:17})).toThrow('allocation limit');expect(()=>state().frame({...source,planes:[]},{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>state().frame({...source,linesizes:[8]},{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>state().frame({...source,pts:{value:0n,timeBase:{num:0n,den:1n}}},{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>state().frame(source,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans normalize only on the actor and timed paths with a per-instance state and refuses runtime commands',async()=>{
 expect(()=>compileVideoFilterChain('normalize')).toThrow('Unsupported video filter');
 const plan=planTimedVideoGraph('normalize=smoothing=2',[{geometry:{format:'yuv420p',width:8,height:8},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}}],[null]);expect(plan).toBeDefined();
 const actors=createFrameActors('normalize=smoothing=1',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['blackpt','red'],['strength','0.5'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('normalize',command,argument),command).toThrow('normalize runtime commands are not implemented');
  const naive=naiveState(parseNormalizeOptions('smoothing=1')),inputs=[frame('rgb24',8,8,3),frame('rgb24',8,8,4,0.5),frame('rgb24',8,8,5)];
  for(const input of inputs)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});actors.endInput(0,-541478725,3n);
  for(const input of inputs){const result=await actors.readFrame(0);expect(result.code).toBe(0);expect([...result.event!.frame.planes[0]!]).toEqual(naive(input)[0]);}
 }finally{actors.dispose();}
});
