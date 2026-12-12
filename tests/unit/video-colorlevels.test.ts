import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorlevelsOperator,colorlevelsPixelFormats,colorlevelsVideoFrame,parseColorlevelsOptions} from '../../packages/avfilter/src/video-ops/colorlevels.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed*13)&255;return {data,stride};});
 return {width,height,pixelFormat:pixelFormat as VideoFrameData['pixelFormat'],planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
};
const maps:Readonly<Record<string,readonly [number,number,number,number]>>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
const gbrpMap=[2,0,1,3] as const;
/** Independent restatement of vf_colorlevels.c: per-frame lrint level tables, the auto min/max scans and the
 * float32 kernel, written directly from the C source. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorlevelsOptions>)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes),f=Math.fround;
 const lrint=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>.5||d===.5&&fl%2!==0?fl+1:fl;};
 const trunc=(v:number)=>{const t=Math.trunc(v);return Number.isFinite(t)&&t>=-2147483648&&t<=2147483647?t:-2147483648;};
 const clip=(v:number)=>v<0?0:v>255?255:v;
 const nbComp=input.pixelFormat==='gbrp'||maps[input.pixelFormat]![3]<0?3:4;
 // preserve_color() of preserve_color.h, every op in float32.
 const preserve=(pc:number,ir:number,ig:number,ib:number,r:number,g:number,b:number):readonly [number,number]=>{
  switch(pc){
   case 1:return [f(Math.max(ir,Math.max(ig,ib))+Math.min(ir,Math.min(ig,ib))),f(Math.max(r,Math.max(g,b))+Math.min(r,Math.min(g,b)))];
   case 2:return [Math.max(ir,Math.max(ig,ib)),Math.max(r,Math.max(g,b))];
   case 3:return [f(f(f(f(ir+ig)+ib)+1)/3),f(f(f(f(r+g)+b)+1)/3)];
   case 4:return [f(f(ir+ig)+ib),f(f(r+g)+b)];
   case 5:{const nn=(x:number,y:number,z:number)=>{const nx=f(x/255),ny=f(y/255),nz=f(z/255);return f(Math.sqrt(f(f(f(nx*nx)+f(ny*ny))+f(nz*nz))));};return [nn(ir,ig,ib),nn(r,g,b)];}
   case 6:{const pp=(x:number,y:number,z:number)=>{const nx=f(x/255),ny=f(y/255),nz=f(z/255),cx=f(f(nx*nx)*nx),cy=f(f(ny*ny)*ny),cz=f(f(nz*nz)*nz);return f(Math.cbrt(f(f(cx+cy)+cz)));};return [pp(ir,ig,ib),pp(r,g,b)];}
   default:return [0,0];
  }
 };
 const map=maps[input.pixelFormat],packed=map!==undefined;
 const pixelBytes=packed?layout.planes[0]!.rowBytes/input.width:1;
 const scanOffsets=packed?map:gbrpMap;
 const scan=(i:number,want:'min'|'max')=>{
  const off=scanOffsets[i]!,acc={v:want==='min'?255:0};
  if(packed){const stride=input.linesizes[0]!,data=input.planes[0]!;
   for(let y=0;y<input.height;y++)for(let x=0;x<input.width*pixelBytes;x+=pixelBytes){const v=data[y*stride+x+off];if(v!==undefined)acc.v=want==='min'?Math.min(acc.v,v):Math.max(acc.v,v);}
  }else{const stride=input.linesizes[0]!,data=input.planes[0]!;
   for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){const v=data[y*stride+x+off];if(v!==undefined)acc.v=want==='min'?Math.min(acc.v,v):Math.max(acc.v,v);}
  }
  return acc.v;
 };
 const table:{imin:number[];omin:number[];coeff:number[]}={imin:[],omin:[],coeff:[]};
 for(let i=0;i<4;i++){
  const r=step.ranges[i]!;let imin=lrint(r.inMin*255),imax=lrint(r.inMax*255);const omin=lrint(r.outMin*255),omax=lrint(r.outMax*255);
  if(i<nbComp){if(imin<0)imin=scan(i,'min');if(imax<0)imax=scan(i,'max');table.imin[i]=imin;table.omin[i]=omin;table.coeff[i]=f((omax-omin)/(imax-imin));}
 }
 const raw=(v:number,i:number)=>trunc(f(f((v-table.imin[i]!)*table.coeff[i]!)+table.omin[i]!));
 const done=(v:number,i:number)=>clip(raw(v,i));
 if(packed){
  const [ro,go,bo,ao]=map!,ha=ao>=0,plane=layout.planes[0]!,stride=input.linesizes[0]!,data=input.planes[0]!;
  const offs=[ro,go,bo,...(ha?[ao]:[])];
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const off=y*stride+x*pixelBytes,dst=plane.offset+y*plane.rowBytes+x*pixelBytes;
   const src=[data[off+ro]!,data[off+go]!,data[off+bo]!];
   const outs=[raw(src[0]!,0),raw(src[1]!,1),raw(src[2]!,2)];
   if(step.preserve>0){const [lin,lout]=preserve(step.preserve,src[0]!,src[1]!,src[2]!,outs[0]!,outs[1]!,outs[2]!);if(lout>0){const ratio=f(lin/lout);for(let i=0;i<3;i++)outs[i]=trunc(f(outs[i]!*ratio));}}
   for(let i=0;i<3;i++)out[dst+offs[i]!]=clip(outs[i]!);
   if(ha)out[dst+ao]=done(data[off+ao]!,3);
  }
 }else{
  const planeOf=[2,0,1],inP=input.planes,strides=input.linesizes,outP=layout.planes;
  if(step.preserve===0){
   for(let c=0;c<3;c++){const p=planeOf[c]!,pl=outP[p]!,stride=strides[p]!,src=inP[p]!;
    for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++)out[pl.offset+y*pl.rowBytes+x]=done(src[y*stride+x]!,c);}
  }else{
   const [pR,pG,pB]=[outP[2]!,outP[0]!,outP[1]!],[sR,sG,sB]=[strides[2]!,strides[0]!,strides[1]!],[iR,iG,iB]=[inP[2]!,inP[0]!,inP[1]!];
   for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
    const ir=iR[y*sR+x]!,ig=iG[y*sG+x]!,ib=iB[y*sB+x]!;
    const outs=[raw(ir,0),raw(ig,1),raw(ib,2)];
    const [lin,lout]=preserve(step.preserve,ir,ig,ib,outs[0]!,outs[1]!,outs[2]!);if(lout>0){const ratio=f(lin/lout);for(let i=0;i<3;i++)outs[i]=trunc(f(outs[i]!*ratio));}
    out[pR.offset+y*pR.rowBytes+x]=clip(outs[0]!);out[pG.offset+y*pG.rowBytes+x]=clip(outs[1]!);out[pB.offset+y*pB.rowBytes+x]=clip(outs[2]!);
   }
  }
 }
 return out;
};
it('parses defaults, shorthand, expressions, preserve consts and refusals',()=>{
 const d=parseColorlevelsOptions(null);
 expect(d).toEqual({name:'colorlevels',ranges:[{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1}],preserve:0});expect(Object.isFrozen(d)).toBe(true);
 const shorthand=parseColorlevelsOptions('0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:lum');
 expect(shorthand.ranges[0]).toEqual({inMin:0.1,inMax:0.5,outMin:0.1,outMax:0.5});
 expect(shorthand.preserve).toBe(1);
 expect(parseColorlevelsOptions('rimin=0.1+0.2').ranges[0]!.inMin).toBeCloseTo(0.3,6);
 expect(parseColorlevelsOptions('romin=max/4').ranges[0]!.outMin).toBe(0.25);
 expect(parseColorlevelsOptions('rimax=max-0.5').ranges[0]!.inMax).toBe(0.5);
 expect(parseColorlevelsOptions('preserve=avg').preserve).toBe(3);
 expect(parseColorlevelsOptions('preserve=2.5').preserve).toBe(2);
 expect(parseColorlevelsOptions('preserve=nrm+1').preserve).toBe(6);
 expect(parseColorlevelsOptions('preserve=default').preserve).toBe(0);
 for(const [options,message]of [['rimin=2','Invalid colorlevels rimin'],['rimin=-1.5','Invalid colorlevels rimin'],['rimin=nan','Invalid colorlevels rimin'],['romin=-0.5','Invalid colorlevels romin'],['romin=1.5','Invalid colorlevels romin'],['preserve=7','Invalid colorlevels preserve'],['preserve=all','Invalid colorlevels preserve'],['foo=1','Unsupported colorlevels option'],['enable=1','timeline'],['threads=1','Unsupported colorlevels option'],['0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:9','']] as const)expect(()=>parseColorlevelsOptions(options),options).toThrow(message);
 expect(colorlevelsPixelFormats).toEqual('0rgb 0bgr argb abgr rgb0 bgr0 rgb24 bgr24 rgb48le bgr48le rgba64le bgra64le rgba bgra gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));expect(colorlevelsOperator.formats!(parseColorlevelsOptions(null))).toBe(colorlevelsPixelFormats);expect(Object.isFrozen(colorlevelsPixelFormats)).toBe(true);
 expect(videoOperator('colorlevels')).toBe(colorlevelsOperator);expect(colorlevelsOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorlevelsOperator.timeline).toBeUndefined();expect(colorlevelsOperator.geometryCommands).toBeUndefined();
});
it('runs the level kernel like native on every executable layout, including auto min/max and preserve',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,3]] as const){
  const input=frame(pixelFormat,width,height),layout=pixelLayout(pixelFormat,width,height);
  for(const options of ['', 'rimin=0.1', 'rimin=0.1:rimax=0.9', 'romin=0.1:romax=0.9', 'rimin=0.2:rimax=0.8:gimin=0.1:gimax=0.9:bimin=0.3:bimax=0.7', 'rimin=-1', 'rimin=-1:rimax=-1', 'gimin=-1:gimax=-1', 'bimin=-1', 'aimin=-1:aimax=-1', 'romin=0.2:gomin=0.1:bomin=0.3:aomin=0.4:romax=0.8:gomax=0.9:bomax=0.7:aomax=0.6', 'rimin=0.1:rimax=0.9:romin=0.1:romax=0.8:preserve=lum', 'rimin=0.2:rimax=0.7:romin=0.2:romax=0.6:preserve=max', 'gimin=0.1:gimax=0.8:gomin=0.1:gomax=0.7:preserve=avg', 'rimin=0.1:rimax=0.9:preserve=sum', 'rimin=0.1:rimax=0.9:preserve=nrm', 'rimin=0.1:rimax=0.9:preserve=pwr', 'rimin=-0.5:rimax=0.5']){
   const step=parseColorlevelsOptions(options),actual=colorlevelsVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBe(1);
   const expected=naive(input,step);
   for(const [index,plane]of layout.planes.entries())expect([...actual.planes[index]!],[pixelFormat,options,index].join('/')).toEqual([...expected.subarray(plane.offset,plane.offset+plane.bytes)]);
  }
 }
});
it('identity settings pass every sample through and output levels clamp',()=>{
 const input=frame('rgba',6,4,3),step=parseColorlevelsOptions('');
 const actual=colorlevelsVideoFrame(input,step,{maxFrameBytes:1<<20});
 const layout=pixelLayout('rgba',6,4);
 for(let i=0;i<layout.bytes;i++)expect(actual.planes[0]![i]).toBe(input.planes[0]![i]);
 const crushed=colorlevelsVideoFrame(input,parseColorlevelsOptions('rimin=0.4:rimax=0.6:romin=0.3:romax=0.7'),{maxFrameBytes:1<<20});
 expect([...crushed.planes[0]!]).toEqual([...naive(input,parseColorlevelsOptions('rimin=0.4:rimax=0.6:romin=0.3:romax=0.7'))]);
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorlevelsOptions('');
 for(const pixelFormat of ['yuv420p','nv12','gray','0rgb','rgb0','rgba64le','gbrap','monow'])expect(()=>colorlevelsVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgba',3,2),planar=frame('gbrp',3,2);
 expect(()=>colorlevelsVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorlevelsVideoFrame({...src,planes:[],linesizes:[]},step,{maxFrameBytes:64})).toThrow();expect(()=>colorlevelsVideoFrame({...planar,planes:planar.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorlevelsVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorlevelsVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{name:'colorlevels',ranges:[{inMin:2,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1}],preserve:0},{name:'colorlevels',ranges:[{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1}],preserve:NaN},{name:'colorlevels',ranges:[{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1},{inMin:0,inMax:1,outMin:0,outMax:1}],preserve:'x' as never}])expect(()=>colorlevelsVideoFrame(src,bad as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid colorlevels settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorlevelsVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorlevels on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorlevels=rimin=0.1:preserve=lum,hflip').plan('rgba',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['colorlevels','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('rgba',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(8*8*4);
 expect(compileVideoFilterChain('colorlevels').plan('yuv420p',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['colorlevels','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]colorlevels=romin=0.4[o]').plan({format:'gbrp',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gbrp');
 const actors=createFrameActors('colorlevels=gimin=-0.5',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgba',width:8,height:8}}]});
 try{for(const [command,argument]of [['rimin','0.5'],['preserve','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorlevels',command,argument),command).toThrow('colorlevels runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(8*8*4);}finally{actors.dispose();}
});
