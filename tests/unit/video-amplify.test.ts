import {expect,it} from 'vitest';
import {compileVideoFilterChain,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {TimedVideoFrameEvent} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {amplifyOperator,amplifyPixelFormats,amplifyScalarBytes,amplifyWindow,createAmplifyConverter,parseAmplifyOptions} from '../../packages/avfilter/src/video-ops/amplify.js';
const time={num:1n,den:25n},clock={timeBase:time,frameRate:{num:25n,den:1n}};
/** Seeded frames whose samples wander a little around a level per frame, so differences fall on both sides of the limits. */
const frame=(pixelFormat:string,width:number,height:number,seed:number,pts=BigInt(seed)):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*977+5;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5+seed)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=(i*29+index*60)%256<8?(seed%2?255:0):((i*29+index*60)%256+((state>>>24)%24)-12+256)%256;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:pts,timeBase:time},metadata:{}};
};
/** Independent restatement of AMPLIFY_SLICE for eight-bit samples in float32 (Math.fround after each C float operation). */
function naive(frames:readonly VideoFrameData[],step:ReturnType<typeof parseAmplifyOptions>):number[][]{
 const f=Math.fround,n=frames.length,center=frames[(n-1)/2]!,layout=pixelLayout(center.pixelFormat,center.width,center.height),scale=f(1/n);
 const even=(v:number)=>{const r=Math.round(v);return Math.abs(v-Math.trunc(v))===0.5&&r%2!==0?r-1:r;};
 return layout.planes.map((plane,p)=>Array.from({length:plane.bytes},(_,i)=>{
  const y=Math.floor(i/plane.rowBytes),x=i%plane.rowBytes,at=(frame:VideoFrameData)=>frame.planes[p]![y*frame.linesizes[p]!+x]!,src=at(center);
  if(!(step.planes&(1<<p)))return src;
  const avg=f(frames.reduce((sum,frame)=>sum+at(frame),0)*scale),diff=f(src-avg),abs=Math.abs(diff);
  if(!(abs<step.threshold&&abs>step.tolerance))return src;
  const limit=diff>=0?Math.trunc(step.high):Math.trunc(step.low),amp=Math.sign(diff)*Math.min(f(abs*step.factor),limit);
  return Math.max(0,Math.min(255,even(f(src+amp))));
 }));
}
it('parses amplify options like native: defaults, shorthand, float ranges, integer flags and statuses',()=>{
 expect(parseAmplifyOptions(null)).toEqual({name:'amplify',radius:2,factor:2,threshold:10,tolerance:0,low:65535,high:65535,planes:7});expect(Object.isFrozen(parseAmplifyOptions(''))).toBe(true);
 expect(parseAmplifyOptions('3:1.5:20:2:4:5:1')).toEqual({name:'amplify',radius:3,factor:1.5,threshold:20,tolerance:2,low:4,high:5,planes:1});
 expect(parseAmplifyOptions('radius=max').radius).toBe(63);expect(parseAmplifyOptions('radius=1.5').radius).toBe(2);expect(parseAmplifyOptions('factor=0.1').factor).toBe(Math.fround(0.1));expect(parseAmplifyOptions('low=3.7').low).toBe(Math.fround(3.7));
 expect(parseAmplifyOptions('planes=255').planes).toBe(255);expect(parseAmplifyOptions('planes=+8').planes).toBe(15);expect(parseAmplifyOptions('planes=-1').planes).toBe(6);expect(parseAmplifyOptions('planes=1+4').planes).toBe(5);expect(parseAmplifyOptions('planes=all').planes).toBe(-1);
 const failures:readonly (readonly [string,string,number])[]=[
  ['radius=0',"Error applying option 'radius' to filter 'amplify': Result too large",222],['radius=64',"Error applying option 'radius' to filter 'amplify': Result too large",222],
  ['factor=65536',"Error applying option 'factor' to filter 'amplify': Result too large",222],['threshold=-1',"Error applying option 'threshold' to filter 'amplify': Result too large",222],
  ['tolerance=q',"Error applying option 'tolerance' to filter 'amplify': Invalid argument",234],['planes=0x100000000',"Error applying option 'planes' to filter 'amplify': Result too large",222],
  ['planes=y',"Error applying option 'planes' to filter 'amplify': Invalid argument",234],['bogus=1',"Error applying option 'bogus' to filter 'amplify': Option not found",8],['1:2:3:4:5:6:7:8',"No option name near '8'",234],
  ['enable=1','Amplify timeline expressions are not implemented',1],['thread_type=slice','amplify generic option thread_type is not implemented',1],
 ];
 for(const [options,message,status]of failures){let error:unknown;try{parseAmplifyOptions(options);}catch(caught){error=caught;}expect(error,options).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).message,options).toBe(message);expect((error as VideoFilterParseError).exitCode,options).toBe(status);}
 expect(amplifyPixelFormats).toHaveLength(61);expect(amplifyPixelFormats.slice(0,7)).toEqual(['gray','gray9le','gray10le','gray12le','gray14le','gray16le','grayf32le']);
 expect(videoOperator('amplify')).toBe(amplifyOperator);expect(amplifyOperator.role).toBe('rate');expect(amplifyOperator.paths).toEqual(['actor','timed']);expect(amplifyOperator.chainOnly).toBe(true);expect(amplifyOperator.refusesCommands).toBe(true);
 expect(amplifyOperator.rateClock!(parseAmplifyOptions(null),clock,'Parsed_amplify_0')).toEqual(clock);
});
it('amplifies the window centre like an independent restatement on every executable format, radius and limit',()=>{
 let checked=0;
 for(const pixelFormat of ['gray','yuv420p','yuv422p','yuv444p','gbrp','yuva420p'])for(const options of ['radius=1','','radius=3:factor=10:threshold=40:tolerance=1','radius=1:factor=100:threshold=300:low=3:high=7','radius=2:planes=1+8:factor=3.3:threshold=12.5','radius=1:factor=0:threshold=65535','radius=1:low=0.9:high=1.9:factor=7'])for(const [width,height]of [[7,5],[2,1]] as const){
  const step=parseAmplifyOptions(options),frames=Array.from({length:step.radius*2+1},(_,k)=>frame(pixelFormat,width,height,k+options.length));
  const actual=amplifyWindow(frames,step,{maxFrameBytes:1<<16});expect(actual.pixelFormat).toBe(pixelFormat);
  expect(actual.planes.map(plane=>[...plane]),`${pixelFormat}/${options}/${width}x${height}`).toEqual(naive(frames,step));checked++;
 }
 expect(checked).toBe(6*7*2);
 const step=parseAmplifyOptions('radius=1');
 for(const pixelFormat of ['rgb24','nv12','rgba','yuvj420p'])expect(()=>amplifyWindow([0,1,2].map(k=>frame(pixelFormat==='yuvj420p'?'yuv420p':pixelFormat,4,4,k)).map(value=>({...value,pixelFormat})),step,{maxFrameBytes:1<<12}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 expect(()=>amplifyWindow([frame('gray',4,4,0),frame('gray',4,4,1)],step,{maxFrameBytes:1<<12})).toThrow('window');
 expect(()=>amplifyWindow([frame('gray',4,4,0),frame('gray',4,3,1),frame('gray',4,4,2)],step,{maxFrameBytes:1<<12})).toThrow('change format or size');
 expect(()=>amplifyWindow([0,1,2].map(k=>frame('gray',4,4,k)),step,{maxFrameBytes:15})).toThrow('allocation limit');
 expect(()=>amplifyWindow([0,1,2].map(k=>({...frame('gray',4,4,k),linesizes:[3]})),step,{maxFrameBytes:1<<12})).toThrow('stride or storage');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>amplifyWindow([0,1,2].map(k=>frame('gray',4,4,k)),step,{maxFrameBytes:1<<12,signal:controller.signal})).toThrow('stop');
});
it('buffers 2*radius+1 frames, stamps each output with the oldest held frame and never flushes',()=>{
 const step=parseAmplifyOptions('radius=1'),released:number[]=[],events=Array.from({length:6},(_,k):TimedVideoFrameEvent=>({kind:'frame',frame:frame('gray',4,2,k,BigInt(10*k)),duration:BigInt(k+1)}));
 const converter=createAmplifyConverter<number>(step,clock,{event:k=>events[k]!,bytes:k=>events[k]!.frame.planes[0]!.length,release:k=>released.push(k),maxFrameBytes:1<<12,maxStateBytes:1<<12});
 expect(converter.outputClock).toEqual(clock);const outputs=[];
 for(let k=0;k<6;k++){const result=[...converter.push(k,BigInt(10*k))];expect(result).toHaveLength(k<3?0:1);outputs.push(...result);expect(converter.retainedFrames).toBe(Math.min(k+1,3));}
 expect(outputs.map(out=>[out.pts,out.duration])).toEqual([[10n,2n],[20n,3n],[30n,4n]]);expect(released).toEqual([0,1,2]);
 expect(outputs.map(out=>[...out.generated!.planes[0]!])).toEqual([1,2,3].map(k=>naive([k,k+1,k+2].map(i=>events[i]!.frame),step)[0]));
 expect(outputs[0]!.generated!.pts).toEqual({value:10n,timeBase:time});expect(converter.stateBytes).toBe(amplifyScalarBytes+[3,4,5].reduce((sum,k)=>sum+events[k]!.frame.planes[0]!.length,0));
 const end=converter.end(77n);expect([...end.frames]).toEqual([]);expect(end.statusPts).toBe(77n);expect(()=>converter.push(6,60n)).toThrow('already ended');
 converter.dispose();expect(released).toEqual([0,1,2,3,4,5]);converter.dispose();expect(released).toHaveLength(6);
});
it('runs activate over the input port, refuses unstamped frames and budgets, and releases what it refuses',()=>{
 const step=parseAmplifyOptions('radius=1'),events=Array.from({length:5},(_,k):TimedVideoFrameEvent=>({kind:'frame',frame:frame('gray',4,2,k),duration:1n}));
 const released:number[]=[],queue=[0,1,2,3,4],options={event:(k:number)=>events[k]!,release:(k:number)=>released.push(k),maxFrameBytes:1<<12};
 const converter=createAmplifyConverter<number>(step,clock,options),port={consume:()=>{const k=queue.shift();return k===undefined?null:{frame:k,pts:BigInt(k)};},acknowledge:()=>queue.length?null:{status:-541478725,pts:5n}};
 const first=converter.activate!(port,true);expect(first.kind).toBe('frame');expect(first.kind==='frame'&&first.output.pts).toBe(1n);
 const second=converter.activate!(port,false);expect(second.kind==='frame'&&second.output.pts).toBe(2n);
 expect(converter.activate!(port,true)).toEqual({kind:'status',status:-541478725,pts:5n});converter.dispose();expect(released).toEqual([0,1,2,3,4]);
 const idle=createAmplifyConverter<number>(step,clock,options);expect(idle.activate!({consume:()=>null,acknowledge:()=>null},true)).toEqual({kind:'request'});expect(idle.activate!({consume:()=>null,acknowledge:()=>null},false)).toEqual({kind:'not-ready'});idle.dispose();
 released.length=0;const strict=createAmplifyConverter<number>(step,clock,{...options,bytes:()=>100,maxStateBytes:amplifyScalarBytes+250});
 expect([...strict.push(0,0n)]).toEqual([]);expect([...strict.push(1,1n)]).toEqual([]);expect(()=>strict.push(2,2n)).toThrow('state budget');expect(released).toEqual([2]);
 expect(()=>strict.push(3,null)).toThrow('without a timestamp');expect(released).toEqual([2,3]);strict.dispose();expect(released).toEqual([2,3,0,1]);
 expect(()=>createAmplifyConverter<number>(step,clock,{maxFrameBytes:64})).toThrow('needs the frame events');
});
it('plans amplify on chains of the actor and timed paths only and refuses runtime commands',async()=>{
 expect(()=>compileVideoFilterChain('amplify')).toThrow('Unsupported video filter');
 const actors=createFrameActors('amplify=radius=1',{maxSteps:256,maxQueuedFrames:8,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:time,frameRate:{num:25n,den:1n},geometry:{format:'gray',width:4,height:2}}]});
 try{for(const [command,argument]of [['factor','3'],['planes','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('amplify',command,argument),command).toThrow('amplify runtime commands are not implemented');
  const inputs=Array.from({length:5},(_,k)=>frame('gray',4,2,k));for(const input of inputs)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});actors.endInput(0,-541478725,5n);
  const seen:bigint[]=[];for(let attempt=0;attempt<8;attempt++){const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(-541478725);break;}seen.push(result.event!.frame.pts!.value);expect([...result.event!.frame.planes[0]!]).toEqual(naive(inputs.slice(seen.length,seen.length+3),parseAmplifyOptions('radius=1'))[0]);}
  expect(seen).toEqual([1n,2n]);
 }finally{actors.dispose();}
});
