import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorchannelmixerOperator,colorchannelmixerPixelFormats,colorchannelmixerVideoFrame,parseColorchannelmixerOptions,preserveColorOption} from '../../packages/avfilter/src/video-ops/colorchannelmixer.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed*13)&255;return {data,stride};});
 return {width,height,pixelFormat:pixelFormat as VideoFrameData['pixelFormat'],planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{keep:1}};
};
const maps:Readonly<Record<string,readonly [number,number,number,number]>>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
/** Independent restatement: per-pixel lrint(v*gain) instead of a shared LUT, gains applied in output-row order. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorchannelmixerOptions>)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes),f=Math.fround;
 const {rr,rg,rb,ra,gr,gg,gb,ga,br,bg,bb,ba,ar,ag,ab,aa,pc,pa}=step,gains=[[rr,rg,rb,ra],[gr,gg,gb,ga],[br,bg,bb,ba],[ar,ag,ab,aa]];
 const lrint=(v:number)=>{if(Number.isNaN(v))return 0;const fl=Math.floor(v),d=v-fl;return d>.5||d===.5&&fl%2!==0?fl+1:fl;};
 const clip=(v:number)=>v<0?0:v>255?255:v,lrintf=lrint;
 const pa32=f(pa);
 const mixPixel=(rin:number,gin:number,bin:number,ain:number,haveAlpha:boolean)=>{
  const ins=[rin,gin,bin,ain],res:number[]=[];
  for(let o=0;o<3;o++){let sum=0;for(let i=0;i<3;i++)sum+=lrint(ins[i]!*(gains[o]![i] as number));if(haveAlpha)sum+=lrint(ain*(gains[o]![3] as number));res.push(sum);}
  let [rout,gout,bout]=res as [number,number,number];
  if(pc>0){
   const [lin,lout]=(()=>{switch(pc){
    case 1:return [f(Math.max(rin,Math.max(gin,bin))+Math.min(rin,Math.min(gin,bin))),f(Math.max(rout,Math.max(gout,bout))+Math.min(rout,Math.min(gout,bout)))];
    case 2:return [Math.max(rin,Math.max(gin,bin)),Math.max(rout,Math.max(gout,bout))];
    case 3:return [f(f(f(f(rin+gin)+bin)+1)/3),f(f(f(f(rout+gout)+bout)+1)/3)];
    case 4:return [f(f(rin+gin)+bin),f(f(rout+gout)+bout)];
    case 5:{const n=(x:number,y:number,z:number)=>{const nx=f(x/255),ny=f(y/255),nz=f(z/255);return f(Math.sqrt(f(f(f(nx*nx)+f(ny*ny))+f(nz*nz))));};return [n(rin,gin,bin),n(rout,gout,bout)];}
    case 6:{const p=(x:number,y:number,z:number)=>{const nx=f(x/255),ny=f(y/255),nz=f(z/255),cx=f(f(nx*nx)*nx),cy=f(f(ny*ny)*ny),cz=f(f(nz*nz)*nz);return f(Math.cbrt(f(f(cx+cy)+cz)));};return [p(rin,gin,bin),p(rout,gout,bout)];}
    default:throw new Error('pc');}})();
   let lo=lout;if(lo<=0)lo=f(1/f(510));const scale=f(lin/lo);
   const fr=f(clip(rout)*scale),fg=f(clip(gout)*scale),fb=f(clip(bout)*scale);
   const lerp=(v0:number,v1:number)=>f(v0+f(f(v1-v0)*pa32));
   rout=lrintf(lerp(rout,fr));gout=lrintf(lerp(gout,fg));bout=lrintf(lerp(bout,fb));
  }
  return [clip(rout),clip(gout),clip(bout)] as const;
 };
 const map=maps[input.pixelFormat];
 if(map){
  const [ro,go,bo,ao]=map,ha=ao>=0,plane=layout.planes[0]!,stride=input.linesizes[0]!,step=plane.rowBytes/input.width;
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const off=y*stride+x*step;
   const rin=input.planes[0]![off+ro]!,gin=input.planes[0]![off+go]!,bin=input.planes[0]![off+bo]!,ain=ha?input.planes[0]![off+ao]!:0;
   const [r,g,b]=mixPixel(rin,gin,bin,ain,ha);
   const dst=plane.offset+y*plane.rowBytes+x*step;
   out[dst+ro]=r;out[dst+go]=g;out[dst+bo]=b;
   if(ha){let asum=0;for(let i=0;i<3;i++)asum+=lrint(ins_at(input.planes[0]!,off,map,i)*(gains[3]![i] as number));asum+=lrint(ain*(gains[3]![3] as number));out[dst+ao]=clip(asum);}
  }
 }else{
  const planes=input.planes.map((data,i)=>({data:data!,stride:input.linesizes[i]!,plane:layout.planes[i]!})),[pG,pB,pR]=[planes[0]!,planes[1]!,planes[2]!];
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
   const rin=pR.data[y*pR.stride+x]!,gin=pG.data[y*pG.stride+x]!,bin=pB.data[y*pB.stride+x]!;
   const [r,g,b]=mixPixel(rin,gin,bin,0,false);
   const row=y*input.width+x;
   out[pR.plane.offset+row]=r;out[pG.plane.offset+row]=g;out[pB.plane.offset+row]=b;
  }
 }
 return out;
};
const ins_at=(data:Uint8Array,off:number,map:readonly number[],i:number)=>data[off+map[i]!]!;
it('parses defaults, shorthand, expressions, preserve consts and refusals',()=>{
 const d=parseColorchannelmixerOptions(null);
 expect(d).toEqual({name:'colorchannelmixer',rr:1,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1,pc:0,pa:0});expect(Object.isFrozen(d)).toBe(true);
 expect(parseColorchannelmixerOptions('0.9:0.1:0:0:0.2:1:0.1:0:0:0.3:1:0:0:0:0:1:0:1')).toMatchObject({rr:0.9,rg:0.1,rb:0,ra:0,gr:0.2,gg:1,gb:0.1,ga:0,br:0,pa:1});
 expect(parseColorchannelmixerOptions('rr=0.5+0.25').rr).toBe(0.75);expect(parseColorchannelmixerOptions('gg=max').gg).toBe(2);expect(parseColorchannelmixerOptions('bb=all').bb).toBe(-1);expect(parseColorchannelmixerOptions('rr=default').rr).toBe(1);expect(parseColorchannelmixerOptions('rg=none').rg).toBe(0);expect(parseColorchannelmixerOptions('pa=0.5*2').pa).toBe(1);
 for(const [mode,expected]of [['none',0],['lum',1],['max',2],['avg',3],['sum',4],['nrm',5],['pwr',6],['0',0],['6',6],['2.5',2],['5.5',6],['default',0],['min',0],['lum+1',2],['max-1',1]] as const)expect(preserveColorOption(mode),mode).toBe(expected);
 expect(parseColorchannelmixerOptions('pc=lum:pa=0.5')).toMatchObject({pc:1,pa:0.5});
 for(const [options,message]of [['rr=2.0000001','Invalid colorchannelmixer rr'],['rr=-2.1','Invalid colorchannelmixer rr'],['rr=nan','Invalid colorchannelmixer rr'],['rr=inf','Invalid colorchannelmixer rr'],['pa=1.5','Invalid colorchannelmixer pa'],['pa=all','Invalid colorchannelmixer pa'],['pc=6.5','Invalid colorchannelmixer pc'],['pc=all','Invalid colorchannelmixer pc'],['pc=-1','Invalid colorchannelmixer pc'],['pc=lu','Invalid colorchannelmixer pc'],['pc=','Invalid colorchannelmixer pc'],['pc=abc','Invalid colorchannelmixer pc'],['foo=1','Unsupported colorchannelmixer option'],['enable=1','timeline'],['threads=1','Unsupported colorchannelmixer option'],['1:2:3:4:5:6:7:8:9:10:11:12:13:14:15:16:17:18:19','']] as const)expect(()=>parseColorchannelmixerOptions(options),options).toThrow(message);
 expect(colorchannelmixerPixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));expect(colorchannelmixerOperator.formats!(parseColorchannelmixerOptions(null))).toBe(colorchannelmixerPixelFormats);expect(Object.isFrozen(colorchannelmixerPixelFormats)).toBe(true);
 expect(videoOperator('colorchannelmixer')).toBe(colorchannelmixerOperator);expect(colorchannelmixerOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorchannelmixerOperator.timeline).toBeUndefined();expect(colorchannelmixerOperator.geometryCommands).toBeUndefined();
});
it('runs the LUT kernel like native on every executable layout and preserve mode',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,3]] as const){
  const input=frame(pixelFormat,width,height),layout=pixelLayout(pixelFormat,width,height);
  for(const options of ['', 'rr=0.5:gg=1.2:bb=0.3', '0.9:0.1:0:0:0.2:1:0.1:0:0:0.3:1:0:0:0:0:1:0:1', 'rr=0.2:rg=0.4:rb=0.1:gr=0.5:gg=0.6:gb=0.2:br=0.1:bg=0.3:bb=0.7:pc=lum:pa=0.5', 'pc=nrm', 'pc=pwr:pa=1', 'pc=avg', 'pc=sum', 'pc=max', 'ra=0.5:ar=0.25:aa=0.8', 'rr=-1.5:bb=2:rg=-0.5']){
   const step=parseColorchannelmixerOptions(options),actual=colorchannelmixerVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBe(1);
   const expected=naive(input,step);
   for(const [index,plane]of layout.planes.entries())expect([...actual.planes[index]!],[pixelFormat,options,index].join('/')).toEqual([...expected.subarray(plane.offset,plane.offset+plane.bytes)]);
  }
 }
});
it('identity gains pass every sample through and boosted gains match the naive mix',()=>{
 const input=frame('rgba',6,4,3),step=parseColorchannelmixerOptions('');
 const actual=colorchannelmixerVideoFrame(input,step,{maxFrameBytes:1<<20});
 const layout=pixelLayout('rgba',6,4);
 for(let i=0;i<layout.bytes;i++)expect(actual.planes[0]![i]).toBe(input.planes[0]![i]);
 const boosted=colorchannelmixerVideoFrame(input,parseColorchannelmixerOptions('rr=2:gg=2:bb=2:aa=2'),{maxFrameBytes:1<<20});
 expect([...boosted.planes[0]!]).toEqual([...naive(input,parseColorchannelmixerOptions('rr=2:gg=2:bb=2:aa=2'))]);
 expect(boosted.planes[0]!.every(v=>v===255||v<255)).toBe(true);
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorchannelmixerOptions('');
 for(const pixelFormat of ['yuv420p','nv12','gray','0rgb','rgb0','rgba64le','gbrap','monow'])expect(()=>colorchannelmixerVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgba',3,2),planar=frame('gbrp',3,2);
 expect(()=>colorchannelmixerVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorchannelmixerVideoFrame({...src,planes:[],linesizes:[]},step,{maxFrameBytes:64})).toThrow();expect(()=>colorchannelmixerVideoFrame({...planar,planes:planar.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorchannelmixerVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorchannelmixerVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{rr:2.1,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1,pc:0,pa:0},{rr:1,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1,pc:7,pa:0},{rr:1,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1,pc:0,pa:1.5},{rr:NaN,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1,pc:0,pa:0}])expect(()=>colorchannelmixerVideoFrame(src,{name:'colorchannelmixer',...bad} as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid colorchannelmixer settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorchannelmixerVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorchannelmixer on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorchannelmixer=rr=0.5:pc=lum:pa=0.5,hflip').plan('rgba',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['colorchannelmixer','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('rgba',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(8*8*4);
 expect(compileVideoFilterChain('colorchannelmixer').plan('yuv420p',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['colorchannelmixer','rgb24']]);
 expect(compileVideoFilterGraph('[0:v]colorchannelmixer=pc=nrm[o]').plan({format:'gbrp',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gbrp');
 const actors=createFrameActors('colorchannelmixer=gg=0.7',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgba',width:8,height:8}}]});
 try{for(const [command,argument]of [['rr','0.5'],['pc','lum'],['pa','0.5'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorchannelmixer',command,argument),command).toThrow('colorchannelmixer runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(8*8*4);}finally{actors.dispose();}
});
