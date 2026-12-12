import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {avgblurOperator,avgblurPixelFormats,avgblurVideoFrame,parseAvgblurOptions} from '../../packages/avfilter/src/video-ops/avgblur.js';
const gray=(data:Uint8Array,width:number,height:number,stride=width):VideoFrameData=>({width,height,pixelFormat:'gray',planes:[data],linesizes:[stride],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{colorRange:2}});
/** Naive edge-replicating box average, the definition filter_slow8 computes with column sums. */
const naive=(plane:Uint8Array,stride:number,width:number,height:number,radius:number,radiusV:number)=>{
 const out=new Uint8Array(width*height),area=(2*radiusV+1)*(2*radius+1);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  let sum=0;
  for(let dy=-radiusV;dy<=radiusV;dy++)for(let dx=-radius;dx<=radius;dx++)sum+=plane[Math.min(height-1,Math.max(0,y+dy))*stride+Math.min(width-1,Math.max(0,x+dx))]!;
  out[y*width+x]=Math.floor(sum/area);
 }
 return out;
};
/** config_input's clamp: radiusV defaults to the sizeX option, both bound to half the chroma plane (plane 1, or plane 0). */
const radii=(layout:ReturnType<typeof pixelLayout>,step:ReturnType<typeof parseAvgblurOptions>)=>{
 const chroma=layout.planes.length>1?layout.planes[1]!:layout.planes[0]!;
 return {radius:Math.min(Math.floor(chroma.width/2),step.sizeX),radiusV:Math.min(Math.floor(chroma.height/2),step.sizeY<=0?step.sizeX:step.sizeY)};
};
it('parses declared defaults, shorthand, integer expressions, ranges and refusals',()=>{
 expect(parseAvgblurOptions(null)).toEqual({name:'avgblur',sizeX:1,planes:15,sizeY:0});expect(Object.isFrozen(parseAvgblurOptions(''))).toBe(true);
 expect(parseAvgblurOptions('3:7:2')).toEqual({name:'avgblur',sizeX:3,planes:7,sizeY:2});expect(parseAvgblurOptions('sizeX=4:sizeY=2:planes=5')).toEqual({name:'avgblur',sizeX:4,planes:5,sizeY:2});
 expect(parseAvgblurOptions('sizeX=0x10').sizeX).toBe(16);expect(parseAvgblurOptions('sizeX=2*3+1').sizeX).toBe(7);expect(parseAvgblurOptions('sizeX=1.5').sizeX).toBe(2);expect(parseAvgblurOptions('sizeX=2.5').sizeX).toBe(2);expect(parseAvgblurOptions('sizeX=3.5').sizeX).toBe(4);
 expect(parseAvgblurOptions('sizeX=max').sizeX).toBe(1024);expect(parseAvgblurOptions('planes=default').planes).toBe(15);expect(parseAvgblurOptions('sizeY=none').sizeY).toBe(0);expect(parseAvgblurOptions('sizeX=default').sizeX).toBe(1);
 expect(parseAvgblurOptions('sizeX=1:sizeX=9').sizeX).toBe(9);expect(parseAvgblurOptions('3:5').planes).toBe(5);expect(parseAvgblurOptions('3:5').sizeY).toBe(0);
 for(const [options,message]of [['sizeX=0','Invalid avgblur sizeX'],['sizeX=1025','Invalid avgblur sizeX'],['sizeX=-1','Invalid avgblur sizeX'],['planes=16','Invalid avgblur planes'],['planes=-1','Invalid avgblur planes'],['sizeY=1025','Invalid avgblur sizeY'],['sizeX=abc','Invalid avgblur sizeX'],['sizeX=','Invalid avgblur sizeX'],['enable=1','timeline'],['enable=between(t\\,0\\,1)','timeline'],['threads=1','Unsupported avgblur option'],['foo=1','Unsupported avgblur option'],['1:2:3:4',''],['sizeX=1:2','']] as const)expect(()=>parseAvgblurOptions(options),options).toThrow(message);
 // The pinned vf_avgblur.c pix_fmts in declared order.
 expect(avgblurPixelFormats).toEqual('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le'.split(' '));expect(avgblurOperator.formats!(parseAvgblurOptions(null))).toBe(avgblurPixelFormats);expect(Object.isFrozen(avgblurPixelFormats)).toBe(true);
 expect(videoOperator('avgblur')).toBe(avgblurOperator);expect(avgblurOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(avgblurOperator.timeline).toBeUndefined();expect(avgblurOperator.geometryCommands).toBeUndefined();
});
it('box-blurs masked planes with edge replication and copies the rest, matching a naive average',()=>{
 let seed=12345;const noise=(length:number)=>Uint8Array.from({length},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
 for(const [pixelFormat,width,height]of [['gray',7,5],['yuv420p',8,6],['yuv422p',7,5],['yuv444p',9,4],['yuva420p',8,6],['gbrp',6,6]] as const){
  const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map(plane=>{const stride=plane.rowBytes+3,data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes+5);for(let i=0;i<data.length;i++)data[i]=noise(1)[0]!;return {data,stride};}),frame:VideoFrameData={width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:42n,timeBase:{num:1n,den:30000n}},metadata:{}};
  for(const description of ['avgblur','avgblur=3:7:2','avgblur=sizeX=5:sizeY=1:planes=5','avgblur=2:0:0','avgblur=9:15']){
   const step=parseAvgblurOptions(description.replace(/^avgblur=?/,'')),{radius,radiusV}=radii(layout,step),actual=avgblurVideoFrame(frame,step,{maxFrameBytes:1<<20});
   expect(actual.width).toBe(width);expect(actual.height).toBe(height);expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(frame.pts);expect(actual.pts).not.toBe(frame.pts);expect(actual.metadata).toEqual({});
   for(const [index,plane]of layout.planes.entries()){
    const masked=(step.planes>>index&1)===1,expected=masked?naive(planes[index]!.data,planes[index]!.stride,plane.width,plane.height,radius,radiusV):null;
    const got=[...actual.planes[index]!];
    if(expected)expect(got,`${pixelFormat}/${description}/plane${index}`).toEqual([...expected]);
    else for(let y=0;y<plane.height;y++)expect(got.slice(y*plane.rowBytes,(y+1)*plane.rowBytes),`${pixelFormat}/${description}/plane${index}/row${y}`).toEqual([...planes[index]!.data.subarray(y*planes[index]!.stride,y*planes[index]!.stride+plane.rowBytes)]);
   }
   // Inputs are never mutated.
   for(const [index,p]of planes.entries())expect(frame.planes[index]).toBe(p.data);
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseAvgblurOptions('3:7:2');
 for(const pixelFormat of ['nv12','rgb24','rgba','bgr24','pal8','monow'])expect(()=>avgblurVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow('not supported');
 expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>avgblurVideoFrame(gray(new Uint8Array(8),3,2,4),step,{maxFrameBytes:7})).toThrow('storage exceeds');expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:0})).toThrow('allocation limit');
 expect(()=>avgblurVideoFrame(gray(new Uint8Array(5),3,2),step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2,2),step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2,3.5),step,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>avgblurVideoFrame({...gray(new Uint8Array(6),3,2),planes:[]},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>avgblurVideoFrame({...gray(new Uint8Array(6),3,2),pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{sizeX:0,planes:1,sizeY:1},{sizeX:1025,planes:1,sizeY:1},{sizeX:1,planes:16,sizeY:1},{sizeX:1,planes:1,sizeY:-1},{sizeX:1.5,planes:1,sizeY:1}])expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2),{name:'avgblur',...bad},{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid avgblur settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>avgblurVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans avgblur on linear, graph and actor paths, converts packed sources like native and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('avgblur=3,hflip,avgblur=sizeX=2:sizeY=1').plan('gray',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['avgblur','hflip','avgblur']);expect(plan.stateBytes).toBe(0);
 const frame=gray(Uint8Array.from({length:64},(_,i)=>(i*37)&255),8,8),output=plan.apply(frame,{maxFrameBytes:64,maxStateBytes:0});expect(output.planes[0]).toHaveLength(64);
 expect(compileVideoFilterChain('avgblur').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['avgblur','yuv420p']]);
 // Native converts packed RGB with alpha to gbrap, which has no frame storage here.
 for(const source of ['rgba','argb','abgr','bgra'])expect(()=>compileVideoFilterChain('avgblur').plan(source,8,8),source).toThrow('Video filter avgblur input negotiates gbrap, which is not implemented');
 expect(compileVideoFilterGraph('[0:v]avgblur=2[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('avgblur=3',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:64,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['sizeX','5'],['planes','0'],['sizeY','2'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('avgblur',command,argument),command).toThrow('avgblur runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
