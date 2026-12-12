import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {selectivecolorOperator,selectivecolorPixelFormats,selectivecolorVideoFrame,parseSelectivecolorOptions} from '../../packages/avfilter/src/video-ops/selectivecolor.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement of the eight-bit selectivecolor kernel: range classification, the five get_scale
 * variants, comp_adjust and av_clip_uint8, every C float op rounded to float32. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseSelectivecolorOptions>)=>{
 const f=Math.fround,layout=pixelLayout(input.pixelFormat,input.width,input.height),map=maps[input.pixelFormat]!,[ro,go,bo,ao]=map,stride=input.linesizes[0]!,out=new Uint8Array(layout.bytes);
 const median=(a:number,b:number,c:number)=>{const s=[a,b,c].sort((x,y)=>x-y);return s[1]!;};
 const scaleOf=(kind:number,r:number,g:number,b:number,min:number,max:number)=>kind===0?max-median(r,g,b):kind===1?median(r,g,b)-min:kind===2?(min<<1)-255:kind===3?(510-(Math.abs((max<<1)-255)+Math.abs((min<<1)-255))+1)>>1:255-(max<<1);
 const lrint=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>0.5||d===0.5&&fl%2!==0?fl+1:fl;};
 const comp=(w:number,v:number,adj:number,k:number,rel:boolean)=>{const mn=-v,mx=f(1-v);let res=f(f(f(-1-adj)*k)-adj);if(rel)res=f(res*mx);const c=res>mx?mx:res<mn?mn:res;return lrint(f(c*w));};
 const inv=f(1/255),clip=(v:number)=>v<0?0:v>255?255:v;
 for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
  const base=y*stride+x*(layout.planes[0]!.rowBytes/input.width),o=y*layout.planes[0]!.rowBytes+x*(layout.planes[0]!.rowBytes/input.width);
  const r=input.planes[0]![base+ro]!,g=input.planes[0]![base+go]!,b=input.planes[0]![base+bo]!,min=Math.min(r,g,b),max=Math.max(r,g,b);
  const flags=(r===max?1:0)|(r===min?8:0)|(g===max?4:0)|(g===min?32:0)|(b===max?16:0)|(b===min?2:0)|((r>128&&g>128&&b>128)?1:0)<<6|(((r||g||b)&&(r!==max||g!==max||b!==max))?1:0)<<7|((r<128&&g<128&&b<128)?1:0)<<8;
  let ar=0,ag=0,ab=0;const rn=f(r*inv),gn=f(g*inv),bn=f(b*inv);
  for(const range of step.ranges)if(flags&range.mask){const w=scaleOf(range.kind,r,g,b,min,max);if(w>0){const [c,m,y,k]=range.cmyk;ar+=comp(w,rn,c,k,step.relative);ag+=comp(w,gn,m,k,step.relative);ab+=comp(w,bn,y,k,step.relative);}}
  out[o+ro]=clip(r+ar);out[o+go]=clip(g+ag);out[o+bo]=clip(b+ab);if(layout.planes[0]!.rowBytes/input.width===4)out[o+ao]=input.planes[0]![base+ao]!;
 }
 return out;
};
it('parses defaults, shorthand, sscanf strings, constants, expressions and refusals',()=>{
 expect(parseSelectivecolorOptions(null)).toEqual({name:'selectivecolor',relative:false,ranges:[]});expect(Object.isFrozen(parseSelectivecolorOptions(''))).toBe(true);
 expect(parseSelectivecolorOptions('relative:0.1 0.2 0.3 0.4')).toMatchObject({relative:true});
 expect(parseSelectivecolorOptions('reds=0.1 0.2 0.3 0.4').ranges).toEqual([{mask:1,kind:0,cmyk:[Math.fround(0.1),Math.fround(0.2),Math.fround(0.3),Math.fround(0.4)]}]);
 expect(parseSelectivecolorOptions('whites=0.1 0.2 0.3 0.4:neutrals=-0.1')).toMatchObject({ranges:[{mask:64,kind:2},{mask:128,kind:3}]});
 expect(parseSelectivecolorOptions('blacks=0.5:yellows=-0.5:cyans=0.5:magentas=-0.5:greens=0.5')).toMatchObject({ranges:[{mask:2,kind:1},{mask:4,kind:0},{mask:8,kind:1},{mask:32,kind:1},{mask:256,kind:4}]});
 expect(parseSelectivecolorOptions('correction_method=relative').relative).toBe(true);expect(parseSelectivecolorOptions('correction_method=absolute').relative).toBe(false);expect(parseSelectivecolorOptions('correction_method=max').relative).toBe(true);expect(parseSelectivecolorOptions('correction_method=min').relative).toBe(false);expect(parseSelectivecolorOptions('correction_method=default').relative).toBe(false);expect(parseSelectivecolorOptions('correction_method=relative+0').relative).toBe(true);expect(parseSelectivecolorOptions('correction_method=0.6').relative).toBe(true);
 expect(parseSelectivecolorOptions('reds=0x1p-1 0.5').ranges[0]!.cmyk[0]).toBe(0.5);expect(parseSelectivecolorOptions('reds=.5').ranges[0]!.cmyk[0]).toBe(0.5);expect(parseSelectivecolorOptions('reds=1e-1').ranges[0]!.cmyk[0]).toBe(Math.fround(0.1));
 expect(parseSelectivecolorOptions('reds=0.1abc 0.2').ranges[0]!.cmyk).toEqual([Math.fround(0.1),0,0,0]);
 expect(parseSelectivecolorOptions('reds=  0.1\t-0.2\n0.3').ranges[0]!.cmyk.slice(0,3)).toEqual([Math.fround(0.1),Math.fround(-0.2),Math.fround(0.3)]);
 expect(parseSelectivecolorOptions('reds=0 0 0 0').ranges).toEqual([]);expect(parseSelectivecolorOptions('reds=').ranges).toEqual([]);
 expect(Number.isNaN(parseSelectivecolorOptions('reds=nan 0.5').ranges[0]!.cmyk[0]!)).toBe(true);expect(parseSelectivecolorOptions('reds=nan').ranges).toEqual([]);
 for(const [options,message]of [['reds=1.5','[-1;1]'],['reds=-1.5','[-1;1]'],['reds=0.1 2','[-1;1]'],['reds=inf','[-1;1]'],['reds=-inf','[-1;1]'],['correction_method=2','correction_method'],['correction_method=all','correction_method'],['correction_method=abc','correction_method'],['psfile=x','psfile'],['foo=1','Unsupported selectivecolor option'],['enable=1','timeline'],['reds','correction_method'],['1:2:3:4:5:6:7:8:9:10:11:12','Missing filter option name']] as const)expect(()=>parseSelectivecolorOptions(options),options).toThrow(message);
 expect(selectivecolorPixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le'.split(' '));expect(selectivecolorOperator.formats!(parseSelectivecolorOptions(null))).toBe(selectivecolorPixelFormats);expect(Object.isFrozen(selectivecolorPixelFormats)).toBe(true);
 expect(videoOperator('selectivecolor')).toBe(selectivecolorOperator);expect(selectivecolorOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(selectivecolorOperator.timeline).toBeUndefined();expect(selectivecolorOperator.geometryCommands).toBeUndefined();
});
it('runs the range-classified CMYK kernel like native on every packed layout',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr'] as const)for(const [width,height]of [[7,5],[4,2]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['reds=0.2 -0.1 0.3 0.4','correction_method=relative:whites=0.1 0.2 0.3 0.4','yellows=-0.5:greens=0.3:blues=0.1 -0.2','neutrals=0.1 0.1 0.1 0.1:blacks=-0.2 -0.1 0 0.3:magentas=0.4','cyans=1 -1 0.5 -0.5','','reds=0.1abc 0.2'] as const){
   const step=parseSelectivecolorOptions(options),actual=selectivecolorVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBeUndefined();
   const expected=naive(input,step);
   expect([...actual.planes[0]!],[pixelFormat,options].join('/')).toEqual([...expected]);
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseSelectivecolorOptions('reds=0.1');
 for(const pixelFormat of ['gray','gbrp','nv12','yuv420p','rgb48le','rgba64le','0rgb','rgb0','yuv420p10le'])expect(()=>selectivecolorVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgb24',3,2);
 expect(()=>selectivecolorVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>selectivecolorVideoFrame({...src,planes:src.planes.slice(0,0)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>selectivecolorVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>selectivecolorVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>selectivecolorVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans selectivecolor on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('selectivecolor=reds=0.2,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','selectivecolor','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('yuv420p',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(192);
 expect(compileVideoFilterChain('selectivecolor').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['selectivecolor','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]selectivecolor=reds=0.1[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('rgb24');
 const actors=createFrameActors('selectivecolor=reds=0.2',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['reds','0.1'],['correction_method','relative'],['psfile','x'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('selectivecolor',command,argument),command).toThrow('selectivecolor runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('rgb24',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(192);}finally{actors.dispose();}
});
