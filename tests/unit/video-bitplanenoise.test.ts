import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {bitplanenoiseOperator,bitplanenoisePixelFormats,bitplanenoiseVideoFrame,parseBitplanenoiseOptions} from '../../packages/avfilter/src/video-ops/bitplanenoise.js';
const gray=(data:Uint8Array,width:number,height:number,stride=width):VideoFrameData=>({width,height,pixelFormat:'gray',planes:[data],linesizes:[stride],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{colorRange:2}});
/** Independent restatement of CHECK_BIT for width >= 2: a pixel is noisy when at least two of its three
 * edge-dependent neighbors share its masked bit. Rows above the last vote downward, the last row upward;
 * a one-row plane collapses every vertical offset to the same row, self-match included. */
const naivePlane=(input:Uint8Array,stride:number,width:number,height:number,bitplane:number)=>{
 const mask=1<<(bitplane-1),ns=height>1?stride:0,out=new Uint8Array(width*height);let stats=0;
 const masked=(index:number)=>(input[index]??0)&mask;
 for(let y=0;y<height;y++){
  const base=y*stride,vOff=y<height-1?ns:-ns;
  for(let x=0;x<width;x++){
   const offsets=x===0?[1,1+vOff,vOff]:x===width-1?[-1,-1+vOff,vOff]:[-1,1,vOff],value=masked(base+x);
   const bit=offsets.filter(offset=>masked(base+x+offset)===value).length>1?1:0;
   stats+=bit;out[y*width+x]=255*bit;
  }
 }
 return {out,stats};
};
it('parses declared defaults, shorthand, integer expressions, booleans and refusals',()=>{
 expect(parseBitplanenoiseOptions(null)).toEqual({name:'bitplanenoise',bitplane:1,filter:false});expect(Object.isFrozen(parseBitplanenoiseOptions(''))).toBe(true);
 expect(parseBitplanenoiseOptions('3:1')).toEqual({name:'bitplanenoise',bitplane:3,filter:true});expect(parseBitplanenoiseOptions('bitplane=5:filter=on')).toEqual({name:'bitplanenoise',bitplane:5,filter:true});
 expect(parseBitplanenoiseOptions('bitplane=0x4').bitplane).toBe(4);expect(parseBitplanenoiseOptions('bitplane=2*3+1').bitplane).toBe(7);expect(parseBitplanenoiseOptions('bitplane=1.5').bitplane).toBe(2);expect(parseBitplanenoiseOptions('bitplane=3.5').bitplane).toBe(4);
 expect(parseBitplanenoiseOptions('bitplane=max').bitplane).toBe(16);expect(parseBitplanenoiseOptions('bitplane=default').bitplane).toBe(1);expect(()=>parseBitplanenoiseOptions('filter=default')).toThrow('Invalid bitplanenoise filter');
 expect(parseBitplanenoiseOptions('filter=true').filter).toBe(true);expect(parseBitplanenoiseOptions('filter=yes').filter).toBe(true);expect(()=>parseBitplanenoiseOptions('filter=2')).toThrow('Invalid bitplanenoise filter');expect(parseBitplanenoiseOptions('filter=').filter).toBe(false);expect(parseBitplanenoiseOptions('filter=on').filter).toBe(true);
 expect(parseBitplanenoiseOptions('bitplane=1:bitplane=9').bitplane).toBe(9);expect(parseBitplanenoiseOptions('3:0').filter).toBe(false);
 for(const [options,message]of [['bitplane=0','Invalid bitplanenoise bitplane'],['bitplane=17','Invalid bitplanenoise bitplane'],['bitplane=-1','Invalid bitplanenoise bitplane'],['bitplane=abc','Invalid bitplanenoise bitplane'],['bitplane=','Invalid bitplanenoise bitplane'],['filter=maybe','Invalid bitplanenoise filter'],['filter=3','Invalid bitplanenoise filter'],['enable=1','timeline'],['threads=1','Unsupported bitplanenoise option'],['foo=1','Unsupported bitplanenoise option'],['1:2:3',''],['bitplane=1:2','']] as const)expect(()=>parseBitplanenoiseOptions(options),options).toThrow(message);
 // The pinned vf_bitplanenoise.c pixfmts in declared order: planar YUV and GBRP, no YUVA, no packed formats.
 expect(bitplanenoisePixelFormats).toEqual('yuv444p yuv422p yuv420p yuv411p yuv440p yuvj422p yuvj444p yuvj420p yuvj411p yuvj440p yuv444p9le yuv422p9le yuv420p9le yuv444p10le yuv422p10le yuv420p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv444p16le yuv422p16le yuv420p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gray gray9le gray10le gray12le gray14le gray16le'.split(' '));expect(bitplanenoiseOperator.formats!(parseBitplanenoiseOptions(null))).toBe(bitplanenoisePixelFormats);expect(Object.isFrozen(bitplanenoisePixelFormats)).toBe(true);
 expect(videoOperator('bitplanenoise')).toBe(bitplanenoiseOperator);expect(bitplanenoiseOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(bitplanenoiseOperator.timeline).toBeUndefined();expect(bitplanenoiseOperator.geometryCommands).toBeUndefined();
});
it('votes per plane like CHECK_BIT, writes lavfi.bitplanenoise metadata and copies unfiltered frames',()=>{
 let seed=999;const noise=(length:number)=>Uint8Array.from({length},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
 for(const [pixelFormat,width,height]of [['gray',5,4],['yuv420p',8,6],['yuv422p',7,5],['yuv444p',9,4],['gbrp',6,6]] as const){
  const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map(plane=>{const stride=plane.rowBytes+2,data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=noise(1)[0]!;return {data,stride};}),frame:VideoFrameData={width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:7n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
  for(const bitplane of [1,2,4,7,8,9,16])for(const filter of [false,true]){
   const step={name:'bitplanenoise' as const,bitplane,filter},actual=bitplanenoiseVideoFrame(frame,step,{maxFrameBytes:1<<20});
   expect(actual.width).toBe(width);expect(actual.height).toBe(height);expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(frame.pts);expect(actual.metadata.keep).toBe(1);
   for(const [index,plane]of layout.planes.entries()){
    const {out,stats}=naivePlane(planes[index]!.data,planes[index]!.stride,plane.width,plane.height,bitplane);
    const fraction=Math.fround(stats/(plane.width*plane.height)),expected=(1-2*Math.abs(fraction-0.5)).toFixed(6);
    expect(actual.metadata[`lavfi.bitplanenoise.${index}.${bitplane}`],`${pixelFormat}/${bitplane}/${filter}/meta${index}`).toBe(expected);
    if(filter)expect([...actual.planes[index]!],`${pixelFormat}/${bitplane}/plane${index}`).toEqual([...out]);
    else expect(actual.planes[index]).toBe(planes[index]!.data);
   }
   if(!filter)expect(actual.planes).toBe(frame.planes);
  }
 }
 // bitplane above the sample depth makes every masked bit 0, so every pixel is "noisy".
 const wide=bitplanenoiseVideoFrame(gray(Uint8Array.of(1,2,3,4),2,2),parseBitplanenoiseOptions('bitplane=16:filter=1'),{maxFrameBytes:64});
 expect([...wide.planes[0]!]).toEqual([255,255,255,255]);expect(wide.metadata['lavfi.bitplanenoise.0.16']).toBe('0.000000');
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseBitplanenoiseOptions('filter=1');
 for(const pixelFormat of ['nv12','rgb24','rgba','bgr24','pal8','yuva420p','monow'])expect(()=>bitplanenoiseVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow('not supported');
 expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(8),3,2,4),step,{maxFrameBytes:7})).toThrow('storage exceeds');expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:0})).toThrow('allocation limit');
 expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(5),3,2),step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2,2),step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2,3.5),step,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>bitplanenoiseVideoFrame({...gray(new Uint8Array(6),3,2),planes:[]},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>bitplanenoiseVideoFrame({...gray(new Uint8Array(6),3,2),pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{bitplane:0,filter:true},{bitplane:17,filter:true},{bitplane:1.5,filter:true},{bitplane:2,filter:'yes'}])expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2),{name:'bitplanenoise',...bad} as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid bitplanenoise settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>bitplanenoiseVideoFrame(gray(new Uint8Array(6),3,2),step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans bitplanenoise on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('bitplanenoise=3:1,hflip').plan('gray',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['bitplanenoise','hflip']);expect(plan.stateBytes).toBe(0);
 const frame=gray(Uint8Array.from({length:64},(_,i)=>(i*37)&255),8,8),output=plan.apply(frame,{maxFrameBytes:64,maxStateBytes:0});expect(output.planes[0]).toHaveLength(64);
 expect(compileVideoFilterChain('bitplanenoise').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['bitplanenoise','yuv420p']]);
 expect(compileVideoFilterGraph('[0:v]bitplanenoise=filter=1[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('bitplanenoise=3',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:64,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['bitplane','5'],['filter','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('bitplanenoise',command,argument),command).toThrow('bitplanenoise runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
