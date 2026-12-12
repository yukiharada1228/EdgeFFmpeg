import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {monochromeOperator,monochromePixelFormats,monochromeVideoFrame,parseMonochromeOptions} from '../../packages/avfilter/src/video-ops/monochrome.js';
const yuv=(width:number,height:number,seed=7)=>{
 const layout=pixelLayout('yuv420p',width,height),make=(length:number)=>Uint8Array.from({length},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;}),planes=layout.planes.map(plane=>{const stride=plane.rowBytes+3,data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=make(1)[0]!;return {data,stride};});
 return {width,height,pixelFormat:'yuv420p' as const,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of PROCESS/envelope/filter with every C float op rounded to float32. */
const naive=(input:VideoFrameData,cb:number,cr:number,size:number,high:number)=>{
 const f=Math.fround,layout=pixelLayout(input.pixelFormat,input.width,input.height),[subw,subh]=input.pixelFormat==='yuv422p'?[1,0]:input.pixelFormat==='yuv444p'?[0,0]:[1,1];
 const b=f(cb*.5),r=f(cr*.5),invSize=f(1/size),ihigh=f(1-high),imax=f(1/255),beta=f(.6),omb=f(1-beta),out=new Uint8Array(layout.bytes);
 const filter=(u:number,v:number)=>{const db=f(b-u),dr=f(r-v),prod=f(f(f(db*db)+f(dr*dr))*invSize),c=prod>1?1:prod<0?0:prod;return f(Math.exp(f(-c)));};
 const env=(x:number)=>{if(x<beta){const t=f(Math.abs(f(f(x/beta)-1)));return f(1-f(t*t));}const t=f(f(1-x)/omb);return f(f(t*t)*f(3-f(2*t)));};
 const lrint=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>0.5||d===0.5&&fl%2!==0?fl+1:fl;};
 for(let y=0;y<input.height;y++){
  const cy=y>>subh,uBase=cy*input.linesizes[1]!,vBase=cy*input.linesizes[2]!,yBase=y*input.linesizes[0]!;
  for(let x=0;x<input.width;x++){
   const cx=x>>subw,lum=f(input.planes[0]![yBase+x]!)*imax,u=f(f(input.planes[1]![uBase+cx]!)*imax)-.5,v=f(f(input.planes[2]![vBase+cx]!)*imax)-.5;
   let ny=filter(u,v);const tt=env(lum),t=f(tt+f(f(1-tt)*ihigh));
   ny=f(f(f(1-t)*lum)+f(f(t*ny)*lum));
   const p=f(ny*255),n=lrint(p);out[y*layout.planes[0]!.rowBytes+x]=n<0?0:n>255?255:n;
  }
 }
 out.fill(128,layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes);out.fill(128,layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes);
 return out;
};
it('parses declared defaults, shorthand, expressions, constants and refusals',()=>{
 expect(parseMonochromeOptions(null)).toEqual({name:'monochrome',cb:0,cr:0,size:1,high:0});expect(Object.isFrozen(parseMonochromeOptions(''))).toBe(true);
 expect(parseMonochromeOptions('0.5:-0.25:2:0.75')).toEqual({name:'monochrome',cb:0.5,cr:-0.25,size:2,high:0.75});
 expect(parseMonochromeOptions('cb=0.5:cr=-0.2:size=3:high=0.5')).toEqual({name:'monochrome',cb:0.5,cr:Math.fround(-0.2),size:3,high:0.5});
 expect(parseMonochromeOptions('cb=0.5+0.4').cb).toBe(Math.fround(0.9));expect(parseMonochromeOptions('size=1/3').size).toBe(Math.fround(1/3));expect(parseMonochromeOptions('cb=0x1p-1').cb).toBe(-1);expect(()=>parseMonochromeOptions('cb=0x1.8p1')).toThrow('Invalid monochrome cb');
 expect(parseMonochromeOptions('cb=default').cb).toBe(0);expect(parseMonochromeOptions('size=max').size).toBe(10);expect(parseMonochromeOptions('cb=min').cb).toBe(-1);expect(parseMonochromeOptions('cb=none').cb).toBe(0);expect(parseMonochromeOptions('cb=all').cb).toBe(-1);expect(parseMonochromeOptions('high=default').high).toBe(0);
 expect(parseMonochromeOptions('cb=1:cb=-1').cb).toBe(-1);const edge=parseMonochromeOptions('0.1:0.2:0.1:1');expect([edge.cb,edge.cr,edge.size,edge.high]).toEqual([Math.fround(0.1),Math.fround(0.2),Math.fround(0.1),1]);
 for(const [options,message]of [['cb=2','Invalid monochrome cb'],['cb=-1.1','Invalid monochrome cb'],['cb=0.5+0.6','Invalid monochrome cb'],['size=0.09','Invalid monochrome size'],['size=10.1','Invalid monochrome size'],['size=0','Invalid monochrome size'],['high=1.5','Invalid monochrome high'],['high=-0.1','Invalid monochrome high'],['cb=abc','Invalid monochrome cb'],['cb=0/0','Invalid monochrome cb'],['cb=sqrt(-1)','Invalid monochrome cb'],['cb=','Invalid monochrome cb'],['foo=1','Unsupported monochrome option'],['enable=1','timeline'],['threads=1','Unsupported monochrome option'],['1:2:3:4:5','']] as const)expect(()=>parseMonochromeOptions(options),options).toThrow(message);
 // The pinned vf_monochrome.c pix_fmts in declared order: planar YUV/YUVA only, no GBRP, no gray.
 expect(monochromePixelFormats).toEqual('yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le'.split(' '));expect(monochromeOperator.formats!(parseMonochromeOptions(null))).toBe(monochromePixelFormats);expect(Object.isFrozen(monochromePixelFormats)).toBe(true);
 expect(videoOperator('monochrome')).toBe(monochromeOperator);expect(monochromeOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(monochromeOperator.timeline).toBeUndefined();expect(monochromeOperator.geometryCommands).toBeUndefined();
});
it('runs the float32 kernel like native and clears chroma while copying alpha',()=>{
 for(const [pixelFormat,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,3],['yuva420p',8,6]] as const){
  const layout=pixelLayout(pixelFormat,width,height);
  const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91)&255;return {data,stride};});
  const input:VideoFrameData={width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:5n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
  for(const [cb,cr,size,high]of [[0,0,1,0],[0.5,-0.3,2,0.4],[-1,1,0.1,1],[0.2,0.9,10,0.05]] as const){
   const step={name:'monochrome' as const,cb:Math.fround(cb),cr:Math.fround(cr),size:Math.fround(size),high:Math.fround(high)};
   const actual=monochromeVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBe(1);
   expect([...actual.planes[0]!],[pixelFormat,cb,cr,size,high].join('/')).toEqual([...naive(input,cb,cr,size,high).subarray(0,layout.planes[0]!.bytes)]);
   expect(actual.planes[1]!.every(v=>v===128)).toBe(true);expect(actual.planes[2]!.every(v=>v===128)).toBe(true);
   if(layout.planes.length>3){const alpha=layout.planes[3]!;for(let y=0;y<alpha.height;y++)expect([...actual.planes[3]!.subarray(y*alpha.rowBytes,(y+1)*alpha.rowBytes)]).toEqual([...input.planes[3]!.subarray(y*input.linesizes[3]!,y*input.linesizes[3]!+alpha.rowBytes)]);}
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseMonochromeOptions('');
 for(const pixelFormat of ['gray','gbrp','nv12','rgb24','rgba','yuv410p','monow'])expect(()=>monochromeVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=yuv(3,2);
 expect(()=>monochromeVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>monochromeVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>monochromeVideoFrame({...src,linesizes:[src.linesizes[0]!,src.linesizes[1]!,0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>monochromeVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{cb:2,cr:0,size:1,high:0},{cb:0,cr:0,size:0,high:0},{cb:0,cr:0,size:1,high:2},{cb:NaN,cr:0,size:1,high:0}])expect(()=>monochromeVideoFrame(src,{name:'monochrome',...bad} as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid monochrome settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>monochromeVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans monochrome on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('monochrome=0.5,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['monochrome','hflip']);expect(plan.stateBytes).toBe(0);
 const source=yuv(8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(64);expect(output.planes[1]!.every(v=>v===128)).toBe(true);
 expect(compileVideoFilterChain('monochrome').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['monochrome','yuv420p']]);
 expect(compileVideoFilterGraph('[0:v]monochrome=high=0.5[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('monochrome=cb=0.5',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['cb','0.5'],['size','2'],['high','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('monochrome',command,argument),command).toThrow('monochrome runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
