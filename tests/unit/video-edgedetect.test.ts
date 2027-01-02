import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {edgedetectOperator,edgedetectPixelFormats,edgedetectVideoFrame,parseEdgedetectOptions} from '../../packages/avfilter/src/video-ops/edgedetect.js';
/** Padded strides and seeded bytes: flat areas, steps and noise so every threshold branch is taken. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5+seed)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;const x=i%stride,y=Math.floor(i/stride);data[i]=(x+y)%5<2?(x>width/2?230:20):state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of vf_edgedetect.c filter_frame on 2-D arrays: 5x5 gaussian (copied two-sample border), sobel with
 * atan2-free rounded directions, non-maximum suppression, hysteresis on the 8-neighbourhood, and the colormix average. */
function naive(input:VideoFrameData,options:{low:number;high:number;mode:number;planes:number}):number[][]{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),count=input.pixelFormat==='gray'?1:3,low=Math.floor(options.low*255+0.5),high=Math.floor(options.high*255+0.5);
 return layout.planes.map((plane,p)=>{
  const w=plane.width,h=plane.height,src=(x:number,y:number)=>input.planes[p]![y*input.linesizes[p]!+x]!;
  const copy=Array.from({length:w*h},(_,i)=>src(i%w,Math.floor(i/w)));
  if(p>=count||!((1<<p)&options.planes))return copy;
  const kernel=[[2,4,5,4,2],[4,9,12,9,4],[5,12,15,12,5],[4,9,12,9,4],[2,4,5,4,2]];
  const blur=(x:number,y:number)=>{if(y<2||y>=h-2||x<2||x>=w-2)return src(x,y);let sum=0;for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)sum+=kernel[dy+2]![dx+2]!*src(x+dx,y+dy);return Math.floor(sum/159);};
  const blurred=Array.from({length:h},(_,y)=>Array.from({length:w},(_,x)=>blur(x,y)));
  const gradient=Array.from({length:h},()=>new Array<number>(w).fill(0)),direction=Array.from({length:h},()=>new Array<string>(w).fill('v'));
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
   const b=(dx:number,dy:number)=>blurred[y+dy]![x+dx]!;
   const gx=b(1,-1)+2*b(1,0)+b(1,1)-b(-1,-1)-2*b(-1,0)-b(-1,1),gy=b(-1,1)+2*b(0,1)+b(1,1)-b(-1,-1)-2*b(0,-1)-b(1,-1);
   gradient[y]![x]=Math.abs(gx)+Math.abs(gy);
   // The slope gy/gx against round(tan(pi/8)*65536)/65536 and round(tan(3pi/8)*65536)/65536, with strict bounds.
   let d='v';if(gx!==0){const t=gy*65536/gx;if(t>-158218&&t< -27146)d='45up';else if(t>-27146&&t<27146)d='h';else if(t>27146&&t<158218)d='45down';}
   direction[y]![x]=d;
  }
  const thin=Array.from({length:h},()=>new Array<number>(w).fill(0));
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
   const g=gradient[y]![x]!,[a,b]={'45up':[[-1,1],[1,-1]],'45down':[[-1,-1],[1,1]],h:[[-1,0],[1,0]],v:[[0,-1],[0,1]]}[direction[y]![x]!] as [[number,number],[number,number]];
   if(g>gradient[y+a[1]]![x+a[0]]!&&g>gradient[y+b[1]]![x+b[0]]!)thin[y]![x]=Math.min(g,255);
  }
  return copy.map((value,i)=>{
   const x=i%w,y=Math.floor(i/w),t=thin[y]![x]!;let edge=0;
   if(t>high)edge=t;
   else if(x>0&&y>0&&x<w-1&&y<h-1&&t>low&&[[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]].some(([dx,dy])=>thin[y+dy!]![x+dx!]!>high))edge=t;
   return options.mode===1?(edge+value)>>1:edge;
  });
 });
}
it('parses edgedetect options like native: defaults, shorthand, constants, flags arithmetic and statuses',()=>{
 expect(parseEdgedetectOptions(null)).toEqual({name:'edgedetect',high:50/255,low:20/255,highU8:50,lowU8:20,mode:0,planes:7});expect(Object.isFrozen(parseEdgedetectOptions(''))).toBe(true);
 expect(parseEdgedetectOptions('0.4:0.1:canny:y')).toMatchObject({high:0.4,low:0.1,highU8:102,lowU8:26,mode:2,planes:1});
 expect(parseEdgedetectOptions('mode=colormix:planes=r+g').planes).toBe(5);expect(parseEdgedetectOptions('planes=-g').planes).toBe(6);expect(parseEdgedetectOptions('planes=+y').planes).toBe(7);
 expect(parseEdgedetectOptions('planes=u+v-v').planes).toBe(2);expect(parseEdgedetectOptions('planes=0').planes).toBe(0);expect(parseEdgedetectOptions('planes=8').planes).toBe(8);expect(parseEdgedetectOptions('planes=-1').planes).toBe(6);
 expect(parseEdgedetectOptions('planes=all').planes).toBe(-1);expect(parseEdgedetectOptions('planes=max').planes).toBe(7);expect(parseEdgedetectOptions('planes=2*2').planes).toBe(4);expect(parseEdgedetectOptions('planes=0x4').planes).toBe(4);
 expect(parseEdgedetectOptions('mode=2').mode).toBe(2);expect(parseEdgedetectOptions('mode=canny-1').mode).toBe(1);expect(parseEdgedetectOptions('mode=1.5').mode).toBe(2);expect(parseEdgedetectOptions('mode=max').mode).toBe(2);
 expect(parseEdgedetectOptions('low=1:high=0')).toMatchObject({lowU8:255,highU8:0});expect(parseEdgedetectOptions('high=default').highU8).toBe(50);
 const failures:readonly (readonly [string,string,number])[]=[
  ['mode=3',"Error applying option 'mode' to filter 'edgedetect': Result too large",222],['mode=abc',"Error applying option 'mode' to filter 'edgedetect': Invalid argument",234],
  ['low=2',"Error applying option 'low' to filter 'edgedetect': Result too large",222],['high=nan',"Error applying option 'high' to filter 'edgedetect': Invalid argument",234],
  ['planes=1.5',"Error applying option 'planes' to filter 'edgedetect': Result too large",222],['planes=y+q',"Error applying option 'planes' to filter 'edgedetect': Invalid argument",234],
  ['planes=0x100000000',"Error applying option 'planes' to filter 'edgedetect': Result too large",222],['planes=',"Error applying option 'planes' to filter 'edgedetect': Invalid argument",234],
  ['foo=1',"Error applying option 'foo' to filter 'edgedetect': Option not found",8],['1:2:3:4:5',"No option name near '5'",234],
  ['enable=1','Edgedetect timeline expressions are not implemented',1],['threads=2','edgedetect generic option threads is not implemented',1],
 ];
 for(const [options,message,status]of failures){let error:unknown;try{parseEdgedetectOptions(options);}catch(caught){error=caught;}expect(error,options).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).message,options).toBe(message);expect((error as VideoFilterParseError).exitCode,options).toBe(status);}
 expect(edgedetectPixelFormats).toEqual({0:['gray'],1:['gbrp','gray'],2:['yuv420p','yuv422p','yuv444p','gbrp','gray']});
 for(const mode of [0,1,2] as const)expect(edgedetectOperator.formats!({...parseEdgedetectOptions(null),mode})).toBe(edgedetectPixelFormats[mode]);
 expect(videoOperator('edgedetect')).toBe(edgedetectOperator);expect(edgedetectOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(edgedetectOperator.refusesCommands).toBe(true);expect(edgedetectOperator.timeline).toBeUndefined();
});
it('runs the canny pipeline like an independent restatement on every mode, format, plane mask and size',()=>{
 let checked=0;
 for(const [mode,formats]of [[0,['gray']],[1,['gbrp','gray']],[2,['yuv420p','yuv422p','yuv444p','gbrp','gray']]] as const)for(const pixelFormat of formats)
  for(const [width,height]of [[13,11],[9,6],[5,5],[4,3],[3,2],[2,7],[1,1],[24,3]] as const)for(const [low,high,planes]of [[20/255,50/255,7],[0,0,7],[0.05,0.1,5],[0.3,0.2,2],[0,1,6],[0.5,0.5,0]] as const){
   const input=frame(pixelFormat,width,height,width*7+height),step={...parseEdgedetectOptions(null),mode,low,high,lowU8:Math.trunc(low*255+0.5),highU8:Math.trunc(high*255+0.5),planes};
   const actual=edgedetectVideoFrame(input,step,{maxFrameBytes:1<<16});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.pts).not.toBe(input.pts);
   expect(actual.planes.map(plane=>[...plane]),`${mode}/${pixelFormat}/${width}x${height}/${low}/${high}/${planes}`).toEqual(naive(input,{low,high,mode,planes}));checked++;
  }
 expect(checked).toBe(8*8*6);
});
it('rejects formats outside the mode list, budgets, malformed storage and cancellation explicitly',()=>{
 const wires=parseEdgedetectOptions(null),canny=parseEdgedetectOptions('mode=canny');
 for(const pixelFormat of ['yuv420p','gbrp','rgb24'])expect(()=>edgedetectVideoFrame(frame(pixelFormat,4,4),wires,{maxFrameBytes:1<<12}),pixelFormat).toThrow('not supported in this mode');
 for(const pixelFormat of ['rgb24','nv12','yuva420p','rgba'])expect(()=>edgedetectVideoFrame(frame(pixelFormat,4,4),canny,{maxFrameBytes:1<<12}),pixelFormat).toThrow('not supported in this mode');
 const source=frame('gray',6,4);
 expect(()=>edgedetectVideoFrame(source,wires,{maxFrameBytes:23})).toThrow('allocation limit');expect(()=>edgedetectVideoFrame(source,wires,{maxFrameBytes:95})).toThrow('allocation limit');
 expect(()=>edgedetectVideoFrame({...source,planes:[]},wires,{maxFrameBytes:1<<12})).toThrow('plane count');expect(()=>edgedetectVideoFrame({...source,linesizes:[5]},wires,{maxFrameBytes:1<<12})).toThrow('stride or storage');
 expect(()=>edgedetectVideoFrame({...source,planes:[source.planes[0]!.subarray(1)]},wires,{maxFrameBytes:1<<12})).toThrow('stride or storage');expect(()=>edgedetectVideoFrame({...source,pts:{value:0n,timeBase:{num:1n,den:0n}}},wires,{maxFrameBytes:1<<12})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>edgedetectVideoFrame(source,wires,{maxFrameBytes:1<<12,signal:controller.signal})).toThrow('stop');
});
it('plans edgedetect on every path with the mode lists and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('edgedetect,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gray'],['edgedetect','gray'],['hflip','gray']]);expect(plan.stateBytes).toBe(0);
 expect(plan.apply(frame('yuv420p',8,8,3),{maxFrameBytes:1<<16,maxStateBytes:0}).planes[0]).toHaveLength(64);
 expect(compileVideoFilterChain('edgedetect=mode=canny').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['edgedetect','yuv420p']]);
 expect(compileVideoFilterChain('edgedetect=mode=colormix').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['edgedetect','gbrp']]);
 expect(compileVideoFilterGraph('[0:v]edgedetect=mode=canny[o]').plan({format:'yuv444p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv444p');
 const actors=createFrameActors('edgedetect=mode=canny',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['low','0.1'],['mode','canny'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('edgedetect',command,argument),command).toThrow('edgedetect runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('gray',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect([...result.event!.frame.planes[0]!]).toEqual(naive(frame('gray',8,8,3),{low:20/255,high:50/255,mode:2,planes:7})[0]);}finally{actors.dispose();}
});
