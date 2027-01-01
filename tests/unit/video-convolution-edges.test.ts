import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {avprivMirror,convolutionEdgeContracts,convolutionEdgeExecutableFormats,convolutionEdgeNames,convolutionEdgePixelFormats,convolutionEdgeVideoFrame,fusedMultiplyAddFloat32,parseConvolutionEdgeOptions,sobelOperator,prewittOperator,robertsOperator,scharrOperator,kirschOperator} from '../../packages/avfilter/src/video-ops/convolution-edges.js';
import type {ConvolutionEdgeName,ConvolutionEdgeStep} from '../../packages/avfilter/src/video-ops/convolution-edges.js';
const f=Math.fround;
/** Padded planes with odd strides, noise plus 0/255 runs so the gradients reach their extremes. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+width*131+height;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%11<2?0:i%11<4?255:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of filter_<name> + setup_3x3 + filter_slice: reflected neighbours, the kernel sums written out per
 * tap from vf_convolution.c, the exact BigInt fusedMultiplyAdd for the contracted sites and per-operation float32 otherwise. */
const naive=(input:VideoFrameData,step:ConvolutionEdgeStep,contracts:boolean)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 const reflect=(i:number,n:number)=>n===1?0:i<0?-i:i>=n?2*(n-1)-i:i;
 const madd=(a:number,b:number,c:number)=>contracts?fusedMultiplyAdd(a,b,c,24):f(f(a*b)+c);
 const clip=(v:number)=>Math.min(255,Math.max(0,Math.trunc(v)));
 const tap=(c:readonly number[],weights:readonly number[])=>weights.reduce((sum,w,i)=>sum+w*c[i]!,0);
 const magnitude=(a:number,b:number)=>f(Math.sqrt(contracts?fusedMultiplyAdd(a,a,f(b*b),24):f(f(a*a)+f(b*b))));
 const kernels:Record<ConvolutionEdgeName,(c:readonly number[])=>number>={
  sobel:c=>magnitude(tap(c,[-1,-2,-1,0,0,0,1,2,1]),tap(c,[-1,0,1,-2,0,2,-1,0,1])),
  prewitt:c=>magnitude(tap(c,[-1,-1,-1,0,0,0,1,1,1]),tap(c,[-1,0,1,-1,0,1,-1,0,1])),
  roberts:c=>magnitude(c[0]!-c[1]!,c[4]!-c[3]!),
  scharr:c=>magnitude(tap(c,[-47,-162,-47,0,0,0,47,162,47])/256,tap(c,[-47,0,47,-162,0,162,-47,0,47])/256),
  kirsch:c=>Math.abs(Math.max(...[[5,5,5,-3,0,-3,-3,-3,-3],[-3,5,5,5,0,-3,-3,-3,-3],[-3,-3,5,5,0,5,-3,-3,-3],[-3,-3,-3,5,0,5,5,-3,-3],[-3,-3,-3,-3,0,5,5,5,-3],[-3,-3,-3,-3,0,-3,5,5,5],[5,-3,-3,-3,0,-3,-3,5,5],[5,5,-3,-3,0,-3,-3,-3,5]].map(w=>tap(c,w)))),
 };
 for(const [index,plane]of layout.planes.entries()){const src=input.planes[index]!,stride=input.linesizes[index]!;
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){
   const at=(dx:number,dy:number)=>src[reflect(y+dy,plane.height)*stride+reflect(x+dx,plane.width)]!;
   out[plane.offset+y*plane.rowBytes+x]=step.planes&1<<index?clip(madd(kernels[step.name]([at(-1,-1),at(0,-1),at(1,-1),at(-1,0),at(0,0),at(1,0),at(-1,1),at(0,1),at(1,1)]),step.scale,step.delta)):at(0,0);
  }}
 return out;
};
const tight=(output:VideoFrameData)=>{const layout=pixelLayout(output.pixelFormat,output.width,output.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(output.planes[index]!.subarray(y*output.linesizes[index]!,y*output.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
it('parses the common planes/scale/delta options: defaults, positionals, expressions, constants, float32 storage and refusals',()=>{
 for(const name of convolutionEdgeNames){
  expect(parseConvolutionEdgeOptions(name,null)).toEqual({name,planes:15,scale:1,delta:0});expect(Object.isFrozen(parseConvolutionEdgeOptions(name,''))).toBe(true);
  expect(parseConvolutionEdgeOptions(name,'5:0.7:-0.3')).toEqual({name,planes:5,scale:f(0.7),delta:f(-0.3)});
  expect(parseConvolutionEdgeOptions(name,'planes=max:scale=max:delta=min')).toEqual({name,planes:15,scale:65535,delta:-65535});
  expect(parseConvolutionEdgeOptions(name,'planes=2.5:scale=1/3:delta=default+2')).toEqual({name,planes:2,scale:f(1/3),delta:2});
  expect(parseConvolutionEdgeOptions(name,'planes=3.5:scale=none:delta=all')).toEqual({name,planes:4,scale:0,delta:-1});
  expect(parseConvolutionEdgeOptions(name,'delta=1:delta=2').delta).toBe(2);
  for(const [options,message]of [['planes=16','planes'],['planes=-1','planes'],['planes=abc','planes'],['scale=-0.1','scale'],['scale=65536','scale'],['scale=abc','scale'],['delta=-65536','delta'],['delta=70000','delta'],['delta=0/0','delta'],['foo=1','Unsupported'],['threads=1','Unsupported'],['enable=1','timeline'],['1:2:3:4','']] as const)expect(()=>parseConvolutionEdgeOptions(name,options),`${name} ${options}`).toThrow(message);
 }
 expect(()=>parseConvolutionEdgeOptions('convolution' as ConvolutionEdgeName,null)).toThrow('Unsupported');
 // The pinned vf_convolution.c pix_fmts in declared order; the eight-bit members with frame storage run, the rest are refused at plan time.
 expect(convolutionEdgePixelFormats).toHaveLength(57);expect(convolutionEdgePixelFormats.slice(0,3)).toEqual(['yuva444p','yuv444p','yuv440p']);expect(convolutionEdgePixelFormats.at(-1)).toBe('gray16le');
 expect([...convolutionEdgeExecutableFormats].sort()).toEqual(['gbrp','gray','yuv420p','yuv422p','yuv444p','yuva420p']);
 for(const [name,operator]of [['sobel',sobelOperator],['prewitt',prewittOperator],['roberts',robertsOperator],['scharr',scharrOperator],['kirsch',kirschOperator]] as const){
  expect(videoOperator(name)).toBe(operator);expect(operator.formats!(parseConvolutionEdgeOptions(name,null))).toBe(convolutionEdgePixelFormats);
  expect(operator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(operator.refusesCommands).toBe(true);expect(operator.timeline).toBeUndefined();expect(operator.geometryCommands).toBeUndefined();
 }
 // The generic convolution filter is its own operator (convolution.ts) sharing the format list.
 expect(videoOperator('convolution')!.formats!(undefined as never)).toBe(convolutionEdgePixelFormats);
});
it('mirrors like avpriv_mirror and contracts like the reference object code',()=>{
 const reflect=(x:number,w:number)=>{if(w===0)return 0;let v=x;for(;;){if(v>=0&&v<=w)return v;v=v<0?-v:2*w-v;}};
 for(let w=0;w<6;w++)for(let x=-w-2;x<=2*w+2;x++)expect(avprivMirror(x,w),`${x}/${w}`).toBe(reflect(x,w));
 expect(convolutionEdgeContracts('aarch64')).toBe(true);expect(convolutionEdgeContracts('scalar')).toBe(true);expect(convolutionEdgeContracts(undefined)).toBe(true);expect(convolutionEdgeContracts('x86_64')).toBe(false);
 // fusedMultiplyAddFloat32 against the exact BigInt FMA, including binary64 sums that land on float32 midpoints.
 let state=12345;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;};
 const cases:[number,number,number][]=[[f(1+2**-23),f(1+2**-23),f(-1)],[f(3),f(2**-25),f(1)],[f(1),f(1+2**-23),f(2**-24)],[f(1+2**-22),f(1+2**-23),f(-(1+2**-22))],[f(16777215),f(1),f(0.5)],[f(-16777215),f(1),f(-0.5)]];
 for(let i=0;i<20000;i++){const a=f((next()/2**32-0.5)*4096),b=f((next()/2**32)*65535),c=f((next()/2**32-0.5)*131070);cases.push([a,b,c],[f(Math.trunc(a)),f(1+next()/2**40),f(-Math.trunc(a)-0.5)]);}
 for(const [a,b,c]of cases)expect(fusedMultiplyAddFloat32(a,b,c),`${a}*${b}+${c}`).toBe(fusedMultiplyAdd(a,b,c,24));
});
it('runs the five kernels like the independent restatement on every executable format, size, planes mask and arithmetic',()=>{
 const options=['','planes=0','planes=1','planes=6:scale=2','planes=9','scale=65535:delta=-65535','scale=65535','scale=0:delta=65535','delta=-65535','scale=0.06:delta=-29.6','scale=2.67712:delta=0.5','scale=0.52474','scale=3.3:delta=-7.1','scale=0.7:delta=0.3'];
 let compared=0;
 for(const pixelFormat of convolutionEdgeExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[64,6]] as const)for(const name of convolutionEdgeNames)for(const option of options)for(const arithmetic of ['aarch64','x86_64'] as const){
  const step=parseConvolutionEdgeOptions(name,option),input=frame(pixelFormat,width,height,width*height+option.length),actual=convolutionEdgeVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect([actual.width,actual.height]).toEqual([width,height]);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} ${name}=${option} ${arithmetic}`).toEqual(Buffer.from(naive(input,step,arithmetic!=='x86_64')));compared++;
 }
 expect(compared).toBe(6*6*5*14*2);
 // The contracted and rounded kernels differ on these settings, so the arithmetic choice is observable.
 const input=frame('gray',64,32,3),step=parseConvolutionEdgeOptions('kirsch','scale=0.06:delta=-29.6');
 expect(Buffer.from(tight(convolutionEdgeVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic:'aarch64'})))).not.toEqual(Buffer.from(tight(convolutionEdgeVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic:'x86_64'}))));
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseConvolutionEdgeOptions('sobel',null);
 for(const pixelFormat of ['rgb24','rgba','nv12','gbrap','yuv420p10le','gray16le','yuva444p','yuv410p'])expect(()=>convolutionEdgeVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',5,3);
 expect(()=>convolutionEdgeVideoFrame(src,step,{maxFrameBytes:20})).toThrow('allocation limit');expect(()=>convolutionEdgeVideoFrame(src,step,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 expect(()=>convolutionEdgeVideoFrame({...src,planes:src.planes.slice(1)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>convolutionEdgeVideoFrame({...src,linesizes:[1,3,3]},step,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>convolutionEdgeVideoFrame({...src,planes:[src.planes[0]!.subarray(1),src.planes[1]!,src.planes[2]!]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>convolutionEdgeVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{...step,planes:16},{...step,planes:1.5},{...step,scale:-1},{...step,scale:0.1},{...step,delta:NaN},{...step,delta:70000},{...step,name:'convolution'}])expect(()=>convolutionEdgeVideoFrame(src,bad as ConvolutionEdgeStep,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid convolution edge settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>convolutionEdgeVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans the edge operators on every path, refuses formats without frame storage at plan time and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('sobel=planes=1,hflip').plan('rgb24',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['sobel','gbrp'],['hflip','gbrp']]);expect(plan.stateBytes).toBe(0);
 expect(compileVideoFilterChain('kirsch').plan('yuv420p',3,3).stages.map(stage=>stage.operation??'scale')).toEqual(['kirsch']);
 expect(compileVideoFilterGraph('[0:v]scharr=scale=2[o]').plan({format:'gray',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gray');
 for(const source of ['rgba','bgra','gray16be','rgba64be','ya8'])for(const name of convolutionEdgeNames){
  expect(()=>compileVideoFilterChain(name).plan(source,4,4),`${name} ${source}`).toThrow(/not implemented|not supported/);
  expect(()=>compileVideoFilterGraph(`[0:v]${name}[o]`).plan({format:source,width:4,height:4},[null]),`${name} ${source}`).toThrow(/not implemented|not supported/);
 }
 // The generic convolution filter plans on every planner through its own operator (tests/unit/video-gblur-convolution.test.ts).
 expect(compileVideoFilterChain('convolution').plan('gray',4,4).stages.map(stage=>stage.operation??'scale')).toEqual(['convolution']);
 expect(compileVideoFilterGraph('[0:v]convolution[o]').plan({format:'gray',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gray');
 const source=frame('gray',8,8,3);
 for(const name of convolutionEdgeNames){
  const actors=createFrameActors(`${name}=scale=0.06:delta=-29.6`,{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,arithmetic:'x86_64',numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
  try{for(const [command,argument]of [['planes','1'],['scale','2'],['delta','3'],['enable','0']] as const)expect(()=>actors.sendFilterCommand(name,command,argument),`${name} ${command}`).toThrow(`${name} runtime commands are not implemented`);
   actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
   // The actor passes its arithmetic profile to the kernel.
   expect(Buffer.from(tight(result.event!.frame))).toEqual(Buffer.from(naive(source,parseConvolutionEdgeOptions(name,'scale=0.06:delta=-29.6'),false)));}finally{actors.dispose();}
 }
});
