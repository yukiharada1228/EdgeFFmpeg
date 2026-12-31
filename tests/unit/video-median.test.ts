import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {medianExecutableFormats,medianOperator,medianParameters,medianPixelFormats,medianVideoFrame,parseMedianOptions} from '../../packages/avfilter/src/video-ops/median.js';
import type {MedianStep} from '../../packages/avfilter/src/video-ops/median.js';
/** Padded planes with odd strides; noise plus 0/255 runs and flat stretches so percentile ties are common. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+width*131+height;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%11<2?0:i%11<4?255:i%13<3?128:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of vf_median.c: radii clipped against the selected planes as check_params does, the threshold
 * computed in a Float32Array, and per sample the sorted edge-replicated (2r+1)x(2rV+1) window, picking the first value whose
 * cumulative count exceeds t. */
const naive=(input:VideoFrameData,step:MedianStep)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 let radius=step.radius,radiusV=step.radiusV===0?step.radius:step.radiusV;
 layout.planes.forEach((plane,index)=>{if(step.planes>>index&1){if(plane.width<2*radius+1)radius=Math.floor((plane.width-1)/2);if(plane.height<2*radiusV+1)radiusV=Math.floor((plane.height-1)/2);}});
 const f32=new Float32Array(3);f32[0]=(2*radius*radiusV+radiusV+radius);f32[1]=f32[0]*2;f32[2]=f32[1]*step.percentile;const t=Math.trunc(f32[2]);
 for(const [index,plane]of layout.planes.entries()){const src=input.planes[index]!,stride=input.linesizes[index]!;
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){
   if(!(step.planes>>index&1)){out[plane.offset+y*plane.rowBytes+x]=src[y*stride+x]!;continue;}
   const window:number[]=[];
   for(let dy=-radiusV;dy<=radiusV;dy++)for(let dx=-radius;dx<=radius;dx++)window.push(src[Math.min(plane.height-1,Math.max(0,y+dy))*stride+Math.min(plane.width-1,Math.max(0,x+dx))]!);
   window.sort((a,b)=>a-b);let value=-1;for(let v=0;v<256&&value<0;v++)if(window.filter(sample=>sample<=v).length>t)value=v;
   out[plane.offset+y*plane.rowBytes+x]=value;
  }}
 return out;
};
const tight=(output:VideoFrameData)=>{const layout=pixelLayout(output.pixelFormat,output.width,output.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(output.planes[index]!.subarray(y*output.linesizes[index]!,y*output.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
const f=Math.fround;
it('parses median options: defaults, positionals, expressions, constants, float32 percentile, the timeline and refusals',()=>{
 expect(parseMedianOptions(null)).toEqual({name:'median',radius:1,planes:15,radiusV:0,percentile:0.5});expect(Object.isFrozen(parseMedianOptions(''))).toBe(true);
 expect(parseMedianOptions('3:5:2:0.7')).toEqual({name:'median',radius:3,planes:5,radiusV:2,percentile:f(0.7)});
 expect(parseMedianOptions('radius=max:planes=min:radiusV=max:percentile=max')).toEqual({name:'median',radius:127,planes:0,radiusV:127,percentile:1});
 expect(parseMedianOptions('radius=2.5:planes=default:radiusV=3.5:percentile=1/3')).toEqual({name:'median',radius:2,planes:15,radiusV:4,percentile:f(1/3)});
 expect(parseMedianOptions('percentile=none:radiusV=none').percentile).toBe(0);expect(parseMedianOptions('radius=1:radius=9').radius).toBe(9);
 for(const [options,message]of [['radius=0','radius'],['radius=128','radius'],['radius=abc','radius'],['planes=16','planes'],['planes=-1','planes'],['radiusV=-1','radiusV'],['radiusV=128','radiusV'],['percentile=-0.1','percentile'],['percentile=1.5','percentile'],['percentile=0/0','percentile'],['foo=1','Unsupported'],['threads=1','Unsupported'],['enable=1','timeline'],['1:2:3:0.5:5','']] as const)expect(()=>parseMedianOptions(options),options).toThrow(message);
 // The activation parser keeps the validated enable expression; a malformed one fails at parse time as avfilter_init_dict does.
 expect(parseMedianOptions('radius=2:enable=gte(n\\,1)',true)).toEqual({name:'median',radius:2,planes:15,radiusV:0,percentile:0.5,enableExpression:'gte(n,1)'});
 expect(()=>parseMedianOptions('enable=gte(n',true)).toThrow('enable');expect(()=>parseMedianOptions('enable=foo(1)',true)).toThrow('enable');
 // The pinned vf_median.c pix_fmts in declared order; the eight-bit members with frame storage run, the rest are refused at plan time.
 expect(medianPixelFormats).toHaveLength(57);expect(new Set(medianPixelFormats).size).toBe(57);expect(medianPixelFormats.slice(13,18)).toEqual(['yuv410p','gbrp','gbrap','gray','gray9le']);expect(medianPixelFormats.at(-1)).toBe('gray16le');
 expect([...medianExecutableFormats].sort()).toEqual(['gbrp','gray','yuv420p','yuv422p','yuv444p','yuva420p']);
 expect(videoOperator('median')).toBe(medianOperator);expect(medianOperator.formats!(parseMedianOptions(null))).toBe(medianPixelFormats);
 expect(medianOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(medianOperator.refusesCommands).toBe(true);expect(medianOperator.timeline).toBe(true);expect(medianOperator.geometryCommands).toBeUndefined();
});
it('clips radius and radiusV against the selected planes and rounds the threshold in float32 like check_params',()=>{
 const planes=pixelLayout('yuv420p',9,5).planes;
 expect(medianParameters(parseMedianOptions(null),planes)).toEqual({radius:1,radiusV:1,t:4});
 // Chroma is 5x3: radius clips to 2 (from the chroma width), radiusV to 1 (chroma height), persistently for every plane.
 expect(medianParameters(parseMedianOptions('radius=127'),planes)).toEqual({radius:2,radiusV:1,t:Math.trunc(f(f(2*2*1+1+2)*2*0.5))});
 // planes=1 selects only luma: radius 4 and radiusV 2 from the 9x5 luma plane.
 expect(medianParameters(parseMedianOptions('radius=127:planes=1'),planes)).toEqual({radius:4,radiusV:2,t:Math.trunc((2*4*2+2+4)*2*0.5)});
 expect(medianParameters(parseMedianOptions('radius=127:planes=0'),planes)).toEqual({radius:127,radiusV:127,t:Math.trunc((2*127*127+254)*2*0.5)});
 // A 1-wide plane clips radius to 0.
 expect(medianParameters(parseMedianOptions('radius=3:radiusV=2'),pixelLayout('gray',1,9).planes)).toEqual({radius:0,radiusV:2,t:2});
 // t follows the float32 product (truncated), not the binary64 one.
 for(const percentile of ['0.1','0.3','0.7','0.73','0.999999','1/3']){
  const step=parseMedianOptions(`radius=127:radiusV=127:percentile=${percentile}`),expected=new Float32Array([(2*127*127+254)*2]);expected[0]=expected[0]!*step.percentile;
  expect(medianParameters(step,pixelLayout('gray',300,300).planes).t,percentile).toBe(Math.trunc(expected[0]!));
 }
});
it('runs the histogram kernel like the independent sorted-window restatement on every executable format, size, radius and percentile',()=>{
 const options=['','radius=2','3:15:1:0.9','radius=5:percentile=0','radius=4:radiusV=7:percentile=1','planes=1:radius=20','planes=6:radius=2:radiusV=1','planes=0','planes=9:radiusV=3','radius=127:radiusV=127:percentile=0.3','radius=1:radiusV=4:percentile=0.73','percentile=0.999999'];
 let compared=0;
 for(const pixelFormat of medianExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[40,7]] as const)for(const option of options){
  const step=parseMedianOptions(option),input=frame(pixelFormat,width,height,width*height+option.length),actual=medianVideoFrame(input,step,{maxFrameBytes:1<<20});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect([actual.width,actual.height]).toEqual([width,height]);expect(actual.pts).not.toBe(input.pts);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} median=${option}`).toEqual(Buffer.from(naive(input,step)));compared++;
 }
 expect(compared).toBe(6*6*options.length);
 // Every percentile on one wide window: 0 is the minimum, 1 the maximum.
 const input=frame('gray',23,11,5);
 for(let p=0;p<=20;p++){const step=parseMedianOptions(`radius=3:radiusV=2:percentile=${p/20}`);expect(Buffer.from(tight(medianVideoFrame(input,step,{maxFrameBytes:1<<12}))),`p=${p/20}`).toEqual(Buffer.from(naive(input,step)));}
});
it('rejects unsupported layouts, budgets, malformed storage, settings, oversized columns and cancellation explicitly',()=>{
 const step=parseMedianOptions(null);
 for(const pixelFormat of ['rgb24','rgba','nv12','gbrap','yuv420p10le','gray16le','gray16be','yuva444p','yuv410p'])expect(()=>medianVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',5,3);
 expect(()=>medianVideoFrame(src,step,{maxFrameBytes:20})).toThrow('allocation limit');expect(()=>medianVideoFrame(src,step,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 expect(()=>medianVideoFrame({...src,planes:src.planes.slice(1)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>medianVideoFrame({...src,linesizes:[1,3,3]},step,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>medianVideoFrame({...src,planes:[src.planes[0]!.subarray(1),src.planes[1]!,src.planes[2]!]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>medianVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{...step,radius:0},{...step,radius:128},{...step,radius:1.5},{...step,planes:16},{...step,radiusV:-1},{...step,percentile:1.5},{...step,percentile:0.1},{...step,percentile:NaN},{...step,name:'tmedian'}])expect(()=>medianVideoFrame(src,bad as MedianStep,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid median settings');
 // luc[] cursors are uint16: a selected plane with width + radius > 65535 is refused instead of wrapping.
 const wide=frame('gray',65534,1);expect(()=>medianVideoFrame(wide,parseMedianOptions('radius=1'),{maxFrameBytes:1<<17})).not.toThrow();
 const wider=frame('gray',65535,1);expect(()=>medianVideoFrame(wider,parseMedianOptions('radius=1:planes=1'),{maxFrameBytes:1<<17})).toThrow('16-bit histogram column');
 expect(()=>medianVideoFrame(wider,parseMedianOptions('planes=0'),{maxFrameBytes:1<<17})).not.toThrow();
 expect(()=>compileVideoFilterChain('median').plan('gray',65535,1)).toThrow('16-bit histogram column');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>medianVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans median on every path, refuses formats without frame storage and refuses runtime commands, and honours enable= on the actors',async()=>{
 const plan=compileVideoFilterChain('median=planes=1,hflip').plan('rgb24',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['median','gbrp'],['hflip','gbrp']]);expect(plan.stateBytes).toBe(0);
 expect(compileVideoFilterChain('median').plan('yuv420p',3,3).stages.map(stage=>stage.operation??'scale')).toEqual(['median']);
 expect(compileVideoFilterGraph('[0:v]median=radius=2[o]').plan({format:'gray',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gray');
 for(const source of ['rgba','bgra','gray16be','rgba64be','ya8']){
  expect(()=>compileVideoFilterChain('median').plan(source,4,4),source).toThrow(/not implemented|not supported/);
  expect(()=>compileVideoFilterGraph('[0:v]median[o]').plan({format:source,width:4,height:4},[null]),source).toThrow(/not implemented|not supported/);
 }
 expect(()=>compileVideoFilterChain('median=enable=1')).toThrow('timeline');expect(()=>compileVideoFilterGraph('[0:v]median=enable=1[o]')).toThrow('timeline');
 const source=frame('gray',8,8,3),inputs=[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}];
 const actors=createFrameActors('median=radius=2:percentile=0.3',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{for(const [command,argument]of [['radius','2'],['planes','1'],['radiusV','3'],['percentile','0.1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('median',command,argument),command).toThrow('median runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect(Buffer.from(tight(result.event!.frame))).toEqual(Buffer.from(naive(source,parseMedianOptions('radius=2:percentile=0.3'))));}finally{actors.dispose();}
 // enable= over n: frames 0 and 2 pass through unchanged, frames 1 and 3 are filtered.
 const timeline=createFrameActors('median=radius=1:enable=mod(n\\,2)',{maxSteps:256,maxQueuedFrames:8,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{
  const sources=[0,1,2,3].map(n=>({...frame('gray',8,8,10+n),pts:{value:BigInt(n),timeBase:{num:1n,den:25n}}}));
  for(const input of sources)timeline.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});timeline.endInput(0,-541478725,4n);
  for(const [n,input]of sources.entries()){const result=await timeline.readFrame(0);expect(result.code,`frame ${n}`).toBe(0);expect(Buffer.from(tight(result.event!.frame)),`frame ${n}`).toEqual(Buffer.from(n%2?naive(input,parseMedianOptions('radius=1')):tight(input)));}
 }finally{timeline.dispose();}
});
