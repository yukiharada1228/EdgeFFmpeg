import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {casOperator,casPixelFormats,casVideoFrame,parseCasOptions} from '../../packages/avfilter/src/video-ops/cas.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)%7===0?0:(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of cas_slice8: the clamped 3x3 window, the cross/ring extremes, float32 amp/weight with the exact
 * BigInt FMA at the reference build's fmadd sites, and av_clip_uint8 of the arm64 conversion. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseCasOptions>)=>{
 const f=Math.fround,fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),strength=-fma(f(f(4.01)-16),step.strength,16);
 const layout=pixelLayout(input.pixelFormat,input.width,input.height);
 return layout.planes.map((plane,p)=>{
  const at=(x:number,y:number)=>input.planes[p]![Math.min(Math.max(y,0),plane.height-1)*input.linesizes[p]!+Math.min(Math.max(x,0),plane.width-1)]!,out:number[]=[];
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){
   if(!(step.planes>>p&1)){out.push(at(x,y));continue;}
   const cross=[at(x-1,y),at(x,y),at(x+1,y),at(x,y-1),at(x,y+1)],ring=[at(x-1,y-1),at(x+1,y-1),at(x-1,y+1),at(x+1,y+1)];
   const mn=Math.min(...cross)+Math.min(...cross,...ring),mx=Math.max(...cross)+Math.max(...cross,...ring),ratio=f(Math.min(mn,511-mx)/mx);
   const amp=f(Math.sqrt(Number.isNaN(ratio)?0:Math.min(1,Math.max(0,ratio)))),weight=f(amp/strength);
   const value=f(fma(at(x,y-1)+at(x-1,y)+at(x+1,y)+at(x,y+1),weight,at(x,y))/fma(weight,4,1));
   out.push(Number.isNaN(value)?0:Math.min(255,Math.max(0,Math.trunc(value))));
  }
  return out;
 });
};
it('parses defaults, shorthand, expressions, AV_OPT_TYPE_FLAGS plane terms and refusals',()=>{
 const f=Math.fround;
 expect(parseCasOptions(null)).toEqual({name:'cas',strength:0,planes:7});expect(Object.isFrozen(parseCasOptions(''))).toBe(true);
 expect(parseCasOptions('strength=0.6:planes=15')).toMatchObject({strength:f(0.6),planes:15});expect(parseCasOptions('0.6:6')).toMatchObject({strength:f(0.6),planes:6});
 for(const [value,planes]of [['1',1],['0x5',5],['1+4',5],['+8',15],['-2',5],['-1-2',4],['all',-1],['none',0],['default',7],['max',15],['min+2',2],['16',16],['4294967295',-1],['-1.5',6],['0.5*2',1]] as const)expect(parseCasOptions('planes='+value).planes,value).toBe(planes);
 expect(parseCasOptions('strength=max').strength).toBe(1);expect(parseCasOptions('strength=0.1+0.2').strength).toBe(f(0.30000000000000004));
 for(const [options,message]of [['strength=1.5','strength'],['strength=-0.1','strength'],['strength=abc','strength'],['planes=0.5','planes'],['planes=luma','planes'],['planes=0x100000000','planes'],['planes=2.5','planes'],['planes=0/0','planes'],['foo=1','Unsupported cas option'],['enable=1','timeline'],['0.5:1:2','Missing filter option name']] as const)expect(()=>parseCasOptions(options),options).toThrow(message);
 expect(casPixelFormats).toEqual('gray gray9le gray10le gray12le gray14le gray16le yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le gbrap gbrap10le gbrap12le gbrap16le'.split(' '));expect(casOperator.formats!(parseCasOptions(null))).toBe(casPixelFormats);
 expect(videoOperator('cas')).toBe(casOperator);expect(casOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(casOperator.timeline).toBeUndefined();expect(casOperator.refusesCommands).toBe(true);
});
it('runs the sharpening kernel like the independent restatement on every executable layout and plane mask',()=>{
 for(const pixelFormat of ['gray','yuv420p','yuv422p','yuv444p','yuva420p','gbrp'] as const)for(const [width,height]of [[7,5],[4,2],[1,1],[1,4],[5,1]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['','strength=1','strength=0.5:planes=1','strength=0.3:planes=15','planes=0','strength=0.8:planes=-1','strength=0.9:planes=10'] as const){
   const step=parseCasOptions(options),actual=casVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,width,height,options].join('/')).toEqual(naive(input,step));
  }
 }
 // A flat black window has mx = 0: 0/0 clips to amp 0 and the sample passes unchanged.
 const black={...frame('gray',3,3),planes:[new Uint8Array(9)],linesizes:[3]};expect([...casVideoFrame(black,parseCasOptions('strength=1'),{maxFrameBytes:64}).planes[0]!]).toEqual(Array(9).fill(0));
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseCasOptions('strength=0.5');
 for(const pixelFormat of ['rgb24','rgba','nv12','yuv410p','gbrap','gray10le','yuv420p10le'])expect(()=>casVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',4,4);
 expect(()=>casVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>casVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>casVideoFrame({...src,linesizes:[3,2,2]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>casVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 expect(()=>casVideoFrame(src,{...step,strength:2},{maxFrameBytes:64})).toThrow('Invalid cas settings');expect(()=>casVideoFrame(src,{...step,planes:0.5},{maxFrameBytes:64})).toThrow('Invalid cas settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>casVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans cas on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('cas=0.5,hflip').plan('gray',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['cas','hflip']);expect(plan.stateBytes).toBe(0);
 expect(plan.apply(frame('gray',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0}).planes[0]).toHaveLength(64);
 expect(compileVideoFilterChain('cas').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['cas','gbrp']]);
 expect(()=>compileVideoFilterChain('cas').plan('rgba',8,8)).toThrow('negotiates gbrap, which is not implemented');
 expect(compileVideoFilterGraph('[0:v]cas=strength=1[o]').plan({format:'nv12',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('cas=strength=0.5',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['strength','1'],['planes','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('cas',command,argument),command).toThrow('cas runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('gray',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
