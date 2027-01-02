import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorcorrectOperator,colorcorrectPixelFormats,colorcorrectVideoFrame,parseColorcorrectOptions} from '../../packages/avfilter/src/video-ops/colorcorrect.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed+Math.floor(i/stride)*13)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of filter_frame: analysis jobs over ff_slice_pos rows, float32 spot averaging, then PROCESS()
 * with the exact BigInt FMA at each fmadd site of the reference build. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorcorrectOptions>,threads:number)=>{
 const f=Math.fround,fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),imax=f(1/255),clip=(v:number)=>Number.isNaN(v)?0:Math.min(255,Math.max(0,Math.trunc(v)));
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),cw=input.pixelFormat==='yuv444p'?1:2,ch=input.pixelFormat==='yuv420p'||input.pixelFormat==='yuva420p'?2:1;
 const w=layout.planes[1]!.width,h=layout.planes[1]!.height,U=(x:number,y:number)=>input.planes[1]![y*input.linesizes[1]!+x]!,V=(x:number,y:number)=>input.planes[2]![y*input.linesizes[2]!+x]!;
 let {bl,rl,bh,rh}=step;
 if(step.analyze){
  const jobs=step.analyze===3?1:Math.min(h,threads),per:number[][]=[];
  for(let j=0;j<jobs;j++){
   const start=Math.floor(h*j/jobs),end=Math.floor(h*(j+1)/jobs),us:number[]=[],vs:number[]=[];
   for(let y=start;y<end;y++)for(let x=0;x<w;x++){us.push(U(x,y));vs.push(V(x,y));}
   if(step.analyze===1){const mean=(values:number[])=>f(f(f(imax*values.reduce((a,b)=>a+b,0))/(us.length))-0.5);per.push([mean(us),mean(vs),mean(us),mean(vs)]);}
   else if(step.analyze===2)per.push([fma(imax,Math.min(...us),-0.5),fma(imax,Math.min(...vs),-0.5),fma(imax,Math.max(...us),-0.5),fma(imax,Math.max(...vs),-0.5)]);
   else{const median=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b),half=Math.trunc(values.length/2);let i=0;while(i<256&&sorted.filter(v=>v<=i).length<half)i++;return i;};const m=[fma(imax,median(us),-0.5),fma(imax,median(vs),-0.5)];per.push([m[0]!,m[1]!,m[0]!,m[1]!]);}
  }
  const avg=(k:number)=>-f(per.reduce((acc,p)=>f(acc+p[k]!),0)/jobs);[bl,rl,bh,rh]=[avg(0),avg(1),avg(2),avg(3)];
 }
 const bd=f(bh-bl),rd=f(rh-rl),planes=layout.planes.map((plane,index)=>{const rows:number[]=[];for(let y=0;y<plane.height;y++)rows.push(...input.planes[index]!.subarray(y*input.linesizes[index]!,y*input.linesizes[index]!+plane.rowBytes));return rows;});
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const yv=f(input.planes[0]![y*ch*input.linesizes[0]!+x*cw]!*imax),uv=fma(U(x,y),imax,-0.5),vv=fma(V(x,y),imax,-0.5);
  planes[1]![y*w+x]=clip(f(f(f(step.saturation*f(fma(yv,bd,uv)+bl))+0.5)*255));planes[2]![y*w+x]=clip(f(f(f(step.saturation*f(fma(yv,rd,vv)+rl))+0.5)*255));
 }
 return planes;
};
it('parses defaults, shorthand, expressions, analyze constants and refusals',()=>{
 const f=Math.fround;
 expect(parseColorcorrectOptions(null)).toEqual({name:'colorcorrect',rl:0,bl:0,rh:0,bh:0,saturation:1,analyze:0});expect(Object.isFrozen(parseColorcorrectOptions(''))).toBe(true);
 expect(parseColorcorrectOptions('rl=0.3:bl=-0.2:rh=0.1:bh=0.5:saturation=1.7:analyze=minmax')).toMatchObject({rl:f(0.3),bl:f(-0.2),rh:f(0.1),bh:0.5,saturation:f(1.7),analyze:2});
 expect(parseColorcorrectOptions('0.1:0.2:-0.3:0.4:0.5:median')).toMatchObject({rl:f(0.1),bl:f(0.2),rh:f(-0.3),bh:f(0.4),saturation:0.5,analyze:3});
 for(const [value,mode]of [['manual',0],['average',1],['minmax',2],['median',3],['1+1',2],['average+2',3],['2.5',2],['max',3]] as const)expect(parseColorcorrectOptions('analyze='+value).analyze,value).toBe(mode);
 expect(parseColorcorrectOptions('saturation=min').saturation).toBe(-3);expect(parseColorcorrectOptions('rh=0.1+0.2').rh).toBe(f(0.30000000000000004));
 for(const [options,message]of [['rl=1.5','rl'],['bl=-1.1','bl'],['rh=abc','rh'],['bh=2','bh'],['saturation=3.1','saturation'],['analyze=4','analyze'],['analyze=mean','analyze'],['analyze=-1','analyze'],['foo=1','Unsupported colorcorrect option'],['enable=1','timeline'],['0:0:0:0:1:0:7','Missing filter option name']] as const)expect(()=>parseColorcorrectOptions(options),options).toThrow(message);
 expect(colorcorrectPixelFormats).toEqual('yuv420p yuv422p yuv440p yuv411p yuv444p yuva420p yuva422p yuva444p yuvj444p yuvj440p yuvj422p yuvj420p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv440p10le yuv444p10le yuv444p12le yuv422p12le yuv440p12le yuv420p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le'.split(' '));expect(colorcorrectOperator.formats!(parseColorcorrectOptions(null))).toBe(colorcorrectPixelFormats);
 expect(videoOperator('colorcorrect')).toBe(colorcorrectOperator);expect(colorcorrectOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorcorrectOperator.timeline).toBeUndefined();expect(colorcorrectOperator.refusesCommands).toBe(true);
});
it('runs every analyze mode like the independent restatement on every executable layout and slice profile',()=>{
 for(const pixelFormat of ['yuv420p','yuv422p','yuv444p','yuva420p'] as const)for(const [width,height]of [[7,5],[4,2],[1,1],[9,13]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['','rl=0.3:bl=-0.2:rh=0.1:bh=0.5:saturation=1.7','rl=-1:bl=1:rh=1:bh=-1:saturation=-3','analyze=average','analyze=average:saturation=2','analyze=minmax','analyze=median:saturation=-1'] as const)for(const threads of [1,2,5,16]){
   const step=parseColorcorrectOptions(options),actual=colorcorrectVideoFrame(input,step,{maxFrameBytes:1<<20,filterThreads:threads});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,width,height,options,threads].join('/')).toEqual(naive(input,step,threads));
  }
 }
 // The omitted profile is the reviewed sixteen-job one.
 const input=frame('yuv444p',5,20,3),step=parseColorcorrectOptions('analyze=average');
 expect(colorcorrectVideoFrame(input,step,{maxFrameBytes:1<<20}).planes).toEqual(colorcorrectVideoFrame(input,step,{maxFrameBytes:1<<20,filterThreads:16}).planes);
});
it('rejects unsupported layouts, budgets, malformed storage, settings, thread profiles and cancellation explicitly',()=>{
 const step=parseColorcorrectOptions('rl=0.2');
 for(const pixelFormat of ['gray','rgb24','gbrp','nv12','yuv440p','yuv411p','yuva444p','yuv420p10le'])expect(()=>colorcorrectVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',4,4);
 expect(()=>colorcorrectVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorcorrectVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorcorrectVideoFrame({...src,linesizes:[4,1,2]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorcorrectVideoFrame({...src,pts:{value:0n,timeBase:{num:-1n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 expect(()=>colorcorrectVideoFrame(src,{...step,analyze:4 as never},{maxFrameBytes:64})).toThrow('Invalid colorcorrect settings');expect(()=>colorcorrectVideoFrame(src,{...step,saturation:4},{maxFrameBytes:64})).toThrow('Invalid colorcorrect settings');
 expect(()=>colorcorrectVideoFrame(src,step,{maxFrameBytes:64,filterThreads:0})).toThrow('thread profile');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorcorrectVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorcorrect on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorcorrect=analyze=average,hflip').plan('rgb24',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','colorcorrect','hflip']);expect(plan.stateBytes).toBe(0);
 expect(plan.apply(frame('rgb24',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0}).planes.map(p=>p.length)).toEqual([64,64,64]);expect(plan.pixelFormat).toBe('yuv444p');
 expect(compileVideoFilterChain('colorcorrect').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['colorcorrect','yuv420p']]);
 expect(()=>compileVideoFilterChain('colorcorrect').plan('rgba',8,8)).toThrow('negotiates yuva444p, which is not implemented');
 expect(compileVideoFilterGraph('[0:v]colorcorrect=saturation=2[o]').plan({format:'gbrp',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv444p');
 const actors=createFrameActors('colorcorrect=rl=0.2',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['rl','0.5'],['saturation','2'],['analyze','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorcorrect',command,argument),command).toThrow('colorcorrect runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('yuv420p',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[1]).toHaveLength(16);}finally{actors.dispose();}
});
