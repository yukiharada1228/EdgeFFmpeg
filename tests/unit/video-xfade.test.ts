import {expect,it} from 'vitest';
import {planTimedVideoGraph,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {parseXfadeOptions,xfadeClock,xfadeGeometry,xfadeOperator,xfadePixelFormats} from '../../packages/avfilter/src/video-ops/xfade.js';
import {createXfadeActivator,createXfadeContext,xfadeBlend,xfadeImplementedTransitions,xfadeProgress,xfadeTransitionNames} from '../../packages/avfilter/src/video-xfade.js';
import type {XfadePort,XfadeTransition} from '../../packages/avfilter/src/video-xfade.js';
import {fmaf,hostPowf3,hostSinf} from '../../packages/avfilter/src/xfade-libm.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const f=Math.fround,EOF=-541478725;
/** Frames with padded rows (stride differs per plane) so kernels must honour linesizes. */
const frame=(pixelFormat:string,width:number,height:number,seed:number):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+1;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5+seed)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%5===0?(seed%2?255:0):state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{tag:'a'}};
};
/**
 * Independent restatement of the 8-bit *_TRANSITION macros of vf_xfade.c, written from the C source sample by sample:
 * every float operation rounds to float32, and the reference build's fmadd sites (mix, smoothstep's 3-2t, distance's
 * accumulation, dissolve's hash argument, hblur's size) use the BigInt fusedMultiplyAdd.
 */
function naive(transition:XfadeTransition,a:VideoFrameData,b:VideoFrameData,progress:number):Uint8Array{
 const w=a.width,h=a.height,layout=pixelLayout(a.pixelFormat,w,h),n=layout.planes.length,rgb=layout.pixelFormat==='gbrp',out=new Uint8Array(layout.bytes);
 const fma=(x:number,y:number,z:number)=>fusedMultiplyAdd(x,y,z,24),mix=(x:number,y:number,m:number)=>fma(x,m,f(f(1-m)*y));
 const clipf=(v:number)=>v<0?0:v>1?1:v,ss=(e0:number,e1:number,x:number)=>{const t=clipf(f(f(x-e0)/f(e1-e0)));return f(f(t*t)*fma(t,-2,3));};
 const A=(p:number,x:number,y:number)=>a.planes[p]![y*a.linesizes[p]!+x]!,B=(p:number,x:number,y:number)=>b.planes[p]![y*b.linesizes[p]!+x]!;
 const put=(p:number,x:number,y:number,v:number)=>{out[layout.planes[p]!.offset+y*w+x]=Math.trunc(v)&255;};
 const black=[0,rgb?0:127,rgb?0:127,255],white=[255,rgb?255:127,rgb?255:127,255],phase=f(0.2),hyp=(x:number,y:number)=>f(Math.sqrt(x*x+y*y)),i2=(v:number)=>Math.trunc(v/2);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const smoothed=(s:number,bFirst:boolean)=>{const m=ss(0,1,s);for(let p=0;p<n;p++)put(p,x,y,bFirst?mix(B(p,x,y),A(p,x,y),m):mix(A(p,x,y),B(p,x,y),m));};
  switch(transition){
   case 'fade':for(let p=0;p<n;p++)put(p,x,y,mix(A(p,x,y),B(p,x,y),progress));break;
   case 'wipeleft':{const z=Math.trunc(f(w*progress));for(let p=0;p<n;p++)put(p,x,y,x>z?B(p,x,y):A(p,x,y));break;}
   case 'wiperight':{const z=Math.trunc(f(w*f(1-progress)));for(let p=0;p<n;p++)put(p,x,y,x>z?A(p,x,y):B(p,x,y));break;}
   case 'wipeup':{const z=Math.trunc(f(h*progress));for(let p=0;p<n;p++)put(p,x,y,y>z?B(p,x,y):A(p,x,y));break;}
   case 'wipedown':{const z=Math.trunc(f(h*f(1-progress)));for(let p=0;p<n;p++)put(p,x,y,y>z?A(p,x,y):B(p,x,y));break;}
   case 'slideright':{const zx=Math.trunc(f(progress*w))+x,zz=zx%w;for(let p=0;p<n;p++)put(p,x,y,zx<w?B(p,zz,y):A(p,zz,y));break;}
   case 'slidedown':{const zy=Math.trunc(f(progress*h))+y,zz=zy%h;for(let p=0;p<n;p++)put(p,x,y,zy<h?B(p,x,zz):A(p,x,zz));break;}
   case 'circlecrop':{const z=f(hostPowf3(f(2*Math.abs(f(progress-0.5))))*hyp(i2(w),i2(h)));for(let p=0;p<n;p++)put(p,x,y,z<hyp(x-i2(w),y-i2(h))?black[p]!:progress<0.5?B(p,x,y):A(p,x,y));break;}
   case 'rectcrop':{const d=Math.abs(f(progress-0.5)),zh=Math.trunc(f(d*h)),zw=Math.trunc(f(d*w)),inside=Math.abs(x-i2(w))<zw&&Math.abs(y-i2(h))<zh;for(let p=0;p<n;p++)put(p,x,y,inside?(progress<0.5?B(p,x,y):A(p,x,y)):black[p]!);break;}
   case 'distance':{let dist=0;for(let p=0;p<n;p++){const d=f(f(A(p,x,y)/255)-f(B(p,x,y)/255));dist=fma(d,d,dist);}const c=f(Math.sqrt(dist))<=progress?1:0;for(let p=0;p<n;p++)put(p,x,y,mix(mix(A(p,x,y),B(p,x,y),c),B(p,x,y),progress));break;}
   case 'fadeblack':case 'fadewhite':{const bgs=transition==='fadeblack'?black:white;for(let p=0;p<n;p++){const bg=bgs[p]!;put(p,x,y,mix(mix(A(p,x,y),bg,ss(f(1-phase),1,progress)),mix(bg,B(p,x,y),ss(phase,1,progress)),progress));}break;}
   case 'smoothleft':smoothed(f(f(1+f(x/w))-f(progress*2)),true);break;
   case 'smoothright':smoothed(f(f(1+f(f(f(w-1)-x)/w))-f(progress*2)),true);break;
   case 'smoothup':smoothed(f(f(1+f(y/h))-f(progress*2)),true);break;
   case 'smoothdown':smoothed(f(f(1+f(f(f(h-1)-y)/h))-f(progress*2)),true);break;
   case 'circleopen':smoothed(f(f(hyp(x-i2(w),y-i2(h))/hyp(i2(w),i2(h)))+f(f(progress-0.5)*3)),false);break;
   case 'circleclose':smoothed(f(f(hyp(x-i2(w),y-i2(h))/hyp(i2(w),i2(h)))+f(f(f(1-progress)-0.5)*3)),true);break;
   case 'vertopen':{const w2=f(w/2);smoothed(f(f(2-Math.abs(f(f(x-w2)/w2)))-f(progress*2)),true);break;}
   case 'vertclose':{const w2=f(w/2);smoothed(f(f(1+Math.abs(f(f(x-w2)/w2)))-f(progress*2)),true);break;}
   case 'horzopen':{const h2=f(h/2);smoothed(f(f(2-Math.abs(f(f(y-h2)/h2)))-f(progress*2)),true);break;}
   case 'horzclose':{const h2=f(h/2);smoothed(f(f(1+Math.abs(f(f(y-h2)/h2)))-f(progress*2)),true);break;}
   case 'dissolve':{const r=f(hostSinf(fma(x,f(12.9898),f(y*f(78.233))))*f(43758.545)),fr=f(r-Math.floor(r)),s=f(fma(fr,2,f(progress*2))-1.5);for(let p=0;p<n;p++)put(p,x,y,s>=0.5?A(p,x,y):B(p,x,y));break;}
   case 'pixelize':{const d=Math.min(progress,f(1-progress)),dist=f(Math.ceil(f(d*50))/50),sq=f(f(f(2*dist)*Math.min(w,h))/20);
    const cell=(v:number,limit:number)=>dist>0?Math.trunc(Math.min(f(f(Math.floor(f(v/sq))+0.5)*sq),limit)):v,sx=cell(x,w-1),sy=cell(y,h-1);
    for(let p=0;p<n;p++)put(p,x,y,mix(A(p,sx,sy),B(p,sx,sy),progress));break;}
   case 'hblur':{if(x)break;const prog=f((progress<=0.5?progress:f(1-progress))*2),size=Math.trunc(fma(i2(w),prog,1));
    for(let p=0;p<n;p++){let s0=0,s1=0,count=size;for(let i=0;i<size;i++){s0=f(s0+A(p,i,y));s1=f(s1+B(p,i,y));}
     for(let i=0;i<w;i++){put(p,i,y,mix(f(s0/count),f(s1/count),progress));if(i+size<w){s0=f(s0+(A(p,i+size,y)-A(p,i,y)));s1=f(s1+(B(p,i+size,y)-B(p,i,y)));}else{s0=f(s0-A(p,i,y));s1=f(s1-B(p,i,y));count=f(count-1);}}}break;}
   case 'fadegrays':{const g0=Math.trunc((A(0,x,y)+A(1,x,y)+A(2,x,y))/3),g1=Math.trunc((B(0,x,y)+B(1,x,y)+B(2,x,y))/3);
    for(let p=0;p<n;p++)put(p,x,y,mix(mix(A(p,x,y),g0,ss(f(1-phase),1,progress)),mix(g1,B(p,x,y),ss(phase,1,progress)),progress));break;}
  }
 }
 return out;
}
const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),out=new Uint8Array(layout.bytes);for(const [p,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(frame.planes[p]!.subarray(y*frame.linesizes[p]!,y*frame.linesizes[p]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
it('matches an independent restatement of every ported 8-bit kernel over progress values, formats and odd sizes',()=>{
 const progresses=[1,f(0.9),f(0.75),0.5,f(0.4999999),f(0.3),f(0.1),f(1/3),f(0.05),0];let checked=0;
 for(const transition of xfadeImplementedTransitions)for(const [format,width,height]of [['yuv444p',9,7],['gbrp',8,6],['gray',5,3],['yuv444p',16,1],['gray',1,4]] as const){
  if(transition==='fadegrays'&&format!=='gbrp')continue;
  const a=frame(format,width,height,1),b=frame(format,width,height,2),context=createXfadeContext({format,width,height});
  for(const progress of progresses){const out=xfadeBlend(transition,a,b,progress,context,{maxFrameBytes:1<<16});expect(tight(out),`${transition} ${format} ${width}x${height} ${progress}`).toEqual(naive(transition,a,b,progress));expect(out.metadata).toEqual({tag:'a'});checked++;}
 }
 expect(checked).toBe((xfadeImplementedTransitions.length-1)*5*10+10*1);
});
it('computes fmaf with one rounding, and the progress like the int64/float code of xfade_frame',()=>{
 let state=3;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;};
 for(let i=0;i<20000;i++){const scale=2**((next()%40)-20),a=f((next()/2**32-0.5)*scale),b=f((next()/2**32-0.5)*4),c=f((next()/2**32-0.5)*scale);expect(fmaf(a,b,c),`${a} ${b} ${c}`).toBe(fusedMultiplyAdd(a,b,c,24));}
 // Near-halfway cases where a double sum would round twice.
 expect(fmaf(f(1+2**-23),f(1+2**-23),f(-1))).toBe(fusedMultiplyAdd(f(1+2**-23),f(1+2**-23),f(-1),24));
 expect(fmaf(f(1+2**-12),f(1+2**-12),f(2**-48))).toBe(fusedMultiplyAdd(f(1+2**-12),f(1+2**-12),f(2**-48),24));
 expect(xfadeProgress(0n,25n)).toBe(1);expect(xfadeProgress(25n,25n)).toBe(0);expect(xfadeProgress(26n,25n)).toBe(0);expect(xfadeProgress(1n,3n)).toBe(f(1-f(1/3)));
 // duration 0: 0/0 and x/0 clip to 0 through fmaxnm.
 expect(xfadeProgress(0n,0n)).toBe(0);expect(xfadeProgress(4n,0n)).toBe(0);
 // The host libm models keep their exact points and stay inside float range.
 expect(hostPowf3(1)).toBe(1);expect(hostPowf3(0)).toBe(0);expect(hostPowf3(0.5)).toBe(0.125);expect(()=>hostPowf3(2)).toThrow(RangeError);expect(hostSinf(0)).toBe(0);expect(Number.isNaN(hostSinf(Infinity))).toBe(true);
});
it('parses xfade options like Native: constants only, durations, shorthand, errors and refusals',()=>{
 expect(parseXfadeOptions(null)).toEqual({name:'xfade',transition:'fade',duration:1000000n,offset:0n,expression:null});
 expect(parseXfadeOptions('wipeleft:0.5:4')).toMatchObject({transition:'wipeleft',duration:500000n,offset:4000000n});
 expect(parseXfadeOptions('transition=hblur:offset=-1.5:duration=60')).toMatchObject({transition:'hblur',duration:60000000n,offset:-1500000n});
 expect(parseXfadeOptions(' duration = 250ms : transition = dissolve ')).toMatchObject({transition:'dissolve',duration:250000n});
 expect(parseXfadeOptions('transition=fade:expr=A')).toMatchObject({expression:'A'});
 expect(parseXfadeOptions('transition=custom').transition).toBe('custom');
 const fails=(args:string,code:number,message:string)=>{try{parseXfadeOptions(args);}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode,args).toBe(code);expect((error as Error).message,args).toBe(message);return;}throw new Error('accepted '+args);};
 fails('foo=1',8,"Error applying option 'foo' to filter 'xfade': Option not found");
 for(const value of ['3','fade+0','','FADE','-1'])fails('transition='+value,176,"Error applying option 'transition' to filter 'xfade': Not yet implemented in FFmpeg, patches welcome");
 fails('duration=60.000001',222,"Error applying option 'duration' to filter 'xfade': Result too large");
 fails('duration=-0.5',222,"Error applying option 'duration' to filter 'xfade': Result too large");
 fails('offset=1x',234,"Error applying option 'offset' to filter 'xfade': Invalid argument");
 fails('enable=1',176,"Timeline ('enable' option) not supported with filter 'xfade'");
 fails('fade:1:2:A:5',234,"No option name near '5'");
 for(const transition of xfadeTransitionNames.filter(name=>!(xfadeImplementedTransitions as readonly string[]).includes(name)))fails('transition='+transition,1,`xfade transition ${transition} is not implemented`);
 fails('transition=custom:expr=A',1,'xfade transition=custom (expr) is not implemented');
 fails("transition='fade'",1,'Quoted or escaped xfade options are not implemented');
 fails('threads=2',1,'xfade generic option threads is not implemented');
 // Native's later option error wins over a refusal decided after parsing.
 fails('transition=radial:foo=1',8,"Error applying option 'foo' to filter 'xfade': Option not found");
});
it('configures like config_output: size, time base, frame rate, custom, dissolve profile',()=>{
 const step=parseXfadeOptions(null),clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
 expect(xfadeGeometry([{format:'gray',width:7,height:5},{format:'gray',width:7,height:5}])).toEqual({width:7,height:5});
 expect(()=>xfadeGeometry([{format:'gray',width:7,height:5},{format:'gray',width:7,height:4}])).toThrow('First input link main parameters (size 7x5) do not match the corresponding second input link xfade parameters (size 7x4)');
 expect(xfadeClock(step,[clock,clock],'Parsed_xfade_0')).toEqual(clock);
 expect(()=>xfadeClock(step,[clock,{...clock,timeBase:{num:1n,den:30n}}],'x')).toThrow('First input link main timebase (1/25) do not match the corresponding second input link xfade timebase (1/30)');
 expect(()=>xfadeClock(step,[{...clock,frameRate:{num:1n,den:0n}},clock],'x')).toThrow('The inputs needs to be a constant frame rate; current rate of 1/0 is invalid');
 expect(()=>xfadeClock(step,[clock,{...clock,frameRate:{num:30n,den:1n}}],'x')).toThrow('First input link main frame rate (25/1) do not match the corresponding second input link xfade frame rate (30/1)');
 expect(()=>xfadeClock(parseXfadeOptions('transition=custom'),[clock,clock],'Parsed_xfade_3')).toThrow('Failed to configure output pad on Parsed_xfade_3');
 expect(()=>xfadeClock(parseXfadeOptions('transition=dissolve'),[clock,clock],'x','linux-x64')).toThrow('darwin-arm64 profile only');
 expect(xfadeClock(parseXfadeOptions('transition=dissolve'),[clock,clock],'x','darwin-arm64')).toEqual(clock);
 expect(videoOperator('xfade')).toBe(xfadeOperator);expect(xfadeOperator.paths).toEqual(['actor','timed']);expect(xfadeOperator.refusesCommands).toBe(true);
 expect(xfadePixelFormats.slice(0,6)).toEqual(['yuva444p','yuvj444p','yuv444p','gbrp','gbrap','gray']);expect(xfadePixelFormats).toHaveLength(25);
 // The planner negotiates one format for both inputs and refuses one without storage before output.
 const source=(format:string)=>({geometry:{format,width:4,height:2},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}});
 expect(planTimedVideoGraph('[0:v][1:v]xfade[o]',[source('yuv420p'),source('yuv420p')],[null]).nodes.at(-1)!.outputs[0]!.format).toBe('yuv444p');
 expect(planTimedVideoGraph('[0:v][1:v]xfade[o]',[source('rgb24'),source('gbrp')],[null]).nodes.at(-1)!.outputs[0]!.format).toBe('gbrp');
 expect(()=>planTimedVideoGraph('[0:v][1:v]xfade[o]',[source('yuva420p'),source('yuva420p')],[null])).toThrow('yuva444p');
 expect(()=>planTimedVideoGraph('[0:v][1:v]xfade=transition=fadegrays[o]',[source('yuv420p'),source('yuv420p')],[null])).toThrow('xfade fadegrays in pixel format yuv444p is not implemented');
});
/** A literal port of xfade_activate/forward_frame, run over scripted inputs: pass-through before the offset, blending,
 * EOF back to the first input after the duration, the second input restamped by inputs_offset_pts, early ends. */
function script(a:readonly bigint[],b:readonly bigint[],offsetPts:bigint,durationPts:bigint){
 type Item={pts:bigint;source:'a'|'b'};const queues=[a.map(pts=>({pts,source:'a' as const})),b.map(pts=>({pts,source:'b' as const}))],closed=[false,false],events:string[]=[];
 const activator=createXfadeActivator<Item>({offsetPts,durationPts},item=>item.pts);
 const port=(pad:0|1):XfadePort<Item>=>({peek:()=>closed[pad]?null:queues[pad]![0]??null,consume:()=>closed[pad]?null:queues[pad]!.shift()??null,acknowledge:()=>closed[pad]||queues[pad]!.length?null:{status:EOF,pts:(pad?b:a).length?(pad?b:a).at(-1)!+1n:0n},close:()=>{closed[pad]=true;events.push('close'+pad);}});
 for(let step=0;step<200;step++){const result=activator.activate([port(0),port(1)],true);
  if(result.kind==='frame')events.push(`${result.frame.source}${result.frame.pts}@${result.pts}`);
  else if(result.kind==='blend')events.push(`x${result.a.pts}/${result.b.pts}@${result.pts}:${result.progress.toFixed(2)}`);
  else if(result.kind==='status'){events.push(`eof@${result.pts}`);return events;}
  else if(result.kind==='not-ready')throw new Error('stalled');}
 throw new Error('no end');
}
it('ports the activate branches of xfade_activate and forward_frame',()=>{
 expect(script([0n,1n,2n,3n,4n],[0n,1n,2n,3n],2n,2n)).toEqual(['a0@0','a1@1','x2/0@2:1.00','x3/1@3:0.50','x4/2@4:0.00','b3@5','eof@6']);
 // The transition ends one frame after duration_pts: the first input gets EOF and the second continues.
 expect(script([0n,1n,2n,3n,4n,5n],[0n,1n,2n],1n,1n)).toEqual(['a0@0','x1/0@1:1.00','x2/1@2:0.00','close0','x3/2@3:0.00','eof@4']);
 // First input ends before the offset: the second input is forwarded from inputs_offset_pts = -first pts.
 expect(script([0n,1n],[5n,6n],4n,2n)).toEqual(['a0@0','a1@1','b5@0','b6@1','eof@2']);
 // Second input ends during the transition: EOF with the first input's current pts.
 expect(script([0n,1n,2n,3n],[0n],1n,4n)).toEqual(['a0@0','x1/0@1:1.00','eof@2']);
 // Empty first input: the second input starts at 0 from its EOF-free first frame.
 expect(script([],[3n,4n],0n,1n)).toEqual(['b3@0','b4@1','eof@2']);
 // duration 0: one blended frame with progress 0, then the first input closes.
 expect(script([0n,1n,2n],[0n,1n],1n,0n)).toEqual(['a0@0','x1/0@1:0.00','close0','x2/1@2:0.00','eof@3']);
 expect(()=>script([0n],[0n],0n,1n).length).not.toThrow();
 const untimed=createXfadeActivator<{pts:bigint|null}>({offsetPts:0n,durationPts:1n},item=>item.pts);
 expect(()=>untimed.activate([{peek:()=>({pts:null}),consume:()=>null,acknowledge:()=>null,close:()=>{}},{peek:()=>null,consume:()=>null,acknowledge:()=>null,close:()=>{}}],true)).toThrow('xfade on frames without timestamps is not implemented');
});
it('runs on the activation actors with Native pts and refuses runtime commands',async()=>{
 const geometry={format:'gray',width:4,height:2},clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
 const actors=createFrameActors('[0:v][1:v]xfade=transition=wipeleft:duration=0.08:offset=0.04[o]',{maxSteps:4096,maxQueuedFrames:8,maxQueuedBytes:1<<16,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{...clock,geometry},{...clock,geometry}]});
 try{
  const input=(value:number,pts:number):VideoFrameData=>({width:4,height:2,pixelFormat:'gray',planes:[new Uint8Array(8).fill(value)],linesizes:[4],pts:{value:BigInt(pts),timeBase:clock.timeBase},metadata:{}});
  for(let n=0;n<4;n++){actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input(10+n,n)});actors.sendFrameInput(1,{kind:'frame',duration:1n,frame:input(200+n,n)});}
  actors.endInput(0,EOF,4n);actors.endInput(1,EOF,4n);
  const seen:string[]=[];for(let i=0;i<16;i++){const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(EOF);break;}seen.push(`${result.event!.frame.pts!.value}:${Array.from(result.event!.frame.planes[0]!.subarray(0,4)).join(',')}`);}
  expect(seen).toEqual(['0:10,10,10,10','1:11,11,11,11','2:12,12,12,201','3:13,202,202,202','4:203,203,203,203']);
  expect(()=>actors.sendFilterCommand('xfade','duration','1')).toThrow('xfade runtime commands are not implemented');
 }finally{actors.dispose();}
});
