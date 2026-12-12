import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {dblurOperator,dblurPixelFormats,dblurVideoFrame,parseDblurOptions} from '../../packages/avfilter/src/video-ops/dblur.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed*13)&255;return {data,stride};});
 return {width,height,pixelFormat:pixelFormat as VideoFrameData['pixelFormat'],planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
};
/** Independent restatement of set_params/filter_horizontally/filter_frame with every C float op rounded to float32. */
const naive=(input:VideoFrameData,angle:number,radius:number,planes:number)=>{
 const f=Math.fround,layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 const rad=f(angle*Math.PI/180),mu=f(Math.cos(rad)),nu=f(Math.sin(rad)),mr=f(mu*radius),nr=f(nu*radius);
 const r1=f(mr*mr),r2=f(nr*nr),r3=f(f(f(mu*nu)*radius)*radius);
 const w1=f(Math.sqrt(f(.25+r1))),w2=f(Math.sqrt(f(.25+r2))),a0=f(f(f(w1+.5)*f(w2+.5))-Math.abs(r3));
 const a1=f(f(.5+w2)-a0),a2=f(f(.5+w1)-a0),a3=f(f(a0-w1)-w2);
 const b0=f(1/a0),b1=f(-a2/a0),q=f(-a1/a0),c=f(-a3/a0);
 const lrint=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>.5||d===.5&&fl%2!==0?fl+1:fl;};
 const clip=(v:number)=>v<0?0:v>255?255:v;
 for(let p=0;p<layout.planes.length;p++){
  const plane=layout.planes[p]!,pw=plane.width,ph=plane.height,stride=input.linesizes[p]!;
  const dst=out.subarray(plane.offset,plane.offset+plane.bytes);
  for(let y=0;y<ph;y++)dst.set(input.planes[p]!.subarray(y*stride,y*stride+plane.rowBytes),y*plane.rowBytes);
  if(((planes>>p)&1)===0)continue;
  const buf=new Float32Array(pw*ph);
  for(let y=0;y<ph;y++)for(let x=0;x<pw;x++)buf[y*pw+x]=input.planes[p]![y*stride+x]!;
  const at=(y:number,x:number)=>buf[y*pw+x]!;
  const put=(y:number,x:number,v:number)=>{buf[y*pw+x]=v;};
  if(r3>0){
   for(let y=1;y<ph;y++){let g=f(f(q*at(y,0))+f(c*at(y,0)));for(let x=0;x<pw;x++){const nv=f(f(f(b0*at(y,x))+f(b1*at(y-1,x)))+g);put(y,x,nv);g=f(f(q*nv)+f(c*at(y-1,x)));}}
   for(let y=ph-2;y>=0;y--){let g=f(f(q*at(y,pw-1))+f(c*at(y,pw-1)));for(let x=pw-1;x>=0;x--){const nv=f(f(f(b0*at(y,x))+f(b1*at(y+1,x)))+g);put(y,x,nv);g=f(f(q*nv)+f(c*at(y+1,x)));}}
  }else{
   for(let y=1;y<ph;y++){let g=f(f(q*at(y,pw-1))+f(c*at(y,pw-1)));for(let x=pw-1;x>=0;x--){const nv=f(f(f(b0*at(y,x))+f(b1*at(y-1,x)))+g);put(y,x,nv);g=f(f(q*nv)+f(c*at(y-1,x)));}}
   for(let y=ph-2;y>=0;y--){let g=f(f(q*at(y,0))+f(c*at(y,0)));for(let x=0;x<pw;x++){const nv=f(f(f(b0*at(y,x))+f(b1*at(y+1,x)))+g);put(y,x,nv);g=f(f(q*nv)+f(c*at(y+1,x)));}}
  }
  for(let y=0;y<ph;y++)for(let x=0;x<pw;x++)dst[y*plane.rowBytes+x]=clip(lrint(buf[y*pw+x]!));
 }
 return out;
};
it('parses declared defaults, shorthand, expressions, constants and refusals',()=>{
 expect(parseDblurOptions(null)).toEqual({name:'dblur',angle:45,radius:5,planes:15});expect(Object.isFrozen(parseDblurOptions(''))).toBe(true);
 expect(parseDblurOptions('30:8:7')).toEqual({name:'dblur',angle:30,radius:8,planes:7});
 expect(parseDblurOptions('angle=30:radius=8:planes=7')).toEqual({name:'dblur',angle:30,radius:8,planes:7});
 expect(parseDblurOptions('angle=45+15').angle).toBe(60);expect(parseDblurOptions('radius=2.5*2').radius).toBe(5);expect(parseDblurOptions('planes=1+2').planes).toBe(3);
 expect(parseDblurOptions('angle=default').angle).toBe(45);expect(parseDblurOptions('radius=max').radius).toBe(8192);expect(parseDblurOptions('planes=min').planes).toBe(0);expect(parseDblurOptions('radius=none').radius).toBe(0);expect(parseDblurOptions('angle=30:angle=60').angle).toBe(60);expect(parseDblurOptions('planes=1.5').planes).toBe(2);
 const edge=parseDblurOptions('359.9:8192:15');expect([edge.angle,edge.radius,edge.planes]).toEqual([Math.fround(359.9),Math.fround(8192),15]);
 for(const [options,message]of [['angle=361','Invalid dblur angle'],['angle=-0.5','Invalid dblur angle'],['angle=all','Invalid dblur angle'],['angle=0x1p-1','Invalid dblur angle'],['angle=abc','Invalid dblur angle'],['angle=','Invalid dblur angle'],['radius=8193','Invalid dblur radius'],['radius=-1','Invalid dblur radius'],['radius=nan','Invalid dblur radius'],['planes=16','Invalid dblur planes'],['planes=-1','Invalid dblur planes'],['foo=1','Unsupported dblur option'],['enable=1','timeline'],['threads=1','Unsupported dblur option'],['1:2:3:4','']] as const)expect(()=>parseDblurOptions(options),options).toThrow(message);
 // The pinned vf_dblur.c pix_fmts in declared order.
 expect(dblurPixelFormats).toEqual('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le grayf32le gbrpf32le gbrapf32le'.split(' '));expect(dblurOperator.formats!(parseDblurOptions(null))).toBe(dblurPixelFormats);expect(Object.isFrozen(dblurPixelFormats)).toBe(true);
 expect(videoOperator('dblur')).toBe(dblurOperator);expect(dblurOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(dblurOperator.timeline).toBeUndefined();expect(dblurOperator.geometryCommands).toBeUndefined();
});
it('runs the float32 IIR kernel like native on every executable layout',()=>{
 for(const [pixelFormat,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,3],['yuva420p',8,6],['gbrp',7,5],['gray',6,4]] as const){
  const layout=pixelLayout(pixelFormat,width,height),input=frame(pixelFormat,width,height);
  for(const [angle,radius,planes]of [[45,5,15],[30,8,7],[90,0,15],[0,10,3],[180,2,1],[270,20,9]] as const){
   const step={name:'dblur' as const,angle,radius,planes},actual=dblurVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBe(1);
   const expected=naive(input,angle,radius,planes);
   for(const [index,plane]of layout.planes.entries())expect([...actual.planes[index]!],[pixelFormat,angle,radius,planes,index].join('/')).toEqual([...expected.subarray(plane.offset,plane.offset+plane.bytes)]);
  }
 }
});
it('passes planes through untouched when radius is zero and copies masked-off planes',()=>{
 const input=frame('yuva420p',8,6,11),layout=pixelLayout('yuva420p',8,6);
 const actual=dblurVideoFrame(input,{name:'dblur',angle:30,radius:0,planes:15},{maxFrameBytes:1<<20});
 // radius 0 collapses the recursion to identity: b0=1, b1=q=c=0.
 for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)expect([...actual.planes[index]!.subarray(y*plane.rowBytes,(y+1)*plane.rowBytes)]).toEqual([...input.planes[index]!.subarray(y*input.linesizes[index]!,y*input.linesizes[index]!+plane.rowBytes)]);
 const masked=dblurVideoFrame(input,{name:'dblur',angle:45,radius:20,planes:5},{maxFrameBytes:1<<20});
 const untouched=naive(input,45,20,5);
 for(const [index,plane]of layout.planes.entries())expect([...masked.planes[index]!],[index].join('/')).toEqual([...untouched.subarray(plane.offset,plane.offset+plane.bytes)]);
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseDblurOptions('');
 for(const pixelFormat of ['rgb24','rgba','nv12','yuv410p','monow','yuv420p10le'])expect(()=>dblurVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',3,2);
 expect(()=>dblurVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>dblurVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>dblurVideoFrame({...src,linesizes:[src.linesizes[0]!,src.linesizes[1]!,0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>dblurVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{angle:361,radius:5,planes:15},{angle:0,radius:8193,planes:15},{angle:0,radius:5,planes:16},{angle:NaN,radius:5,planes:15},{angle:0,radius:5,planes:1.5}])expect(()=>dblurVideoFrame(src,{name:'dblur',...bad} as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid dblur settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>dblurVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans dblur on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('dblur=30:8:7,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['dblur','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('yuv420p',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(64);
 expect(compileVideoFilterChain('dblur').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['dblur','yuv420p']]);
 expect(compileVideoFilterGraph('[0:v]dblur=radius=10:planes=5[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('dblur=angle=60',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['angle','30'],['radius','10'],['planes','7'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('dblur',command,argument),command).toThrow('dblur runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
