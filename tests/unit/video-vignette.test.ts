import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {VignetteState,parseVignetteAspect,parseVignetteOptions,vignetteExecutableFormats,vignettePixelFormats,vignetteVideoFrame} from '../../packages/avfilter/src/video-ops/vignette.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
import {darwinCos,darwinHypot} from '../../packages/swresample/src/darwin-libm.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7,pts=3n):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Naive vf_vignette for one stream: config_props, update_context per frame or once, the LCG dither and the per-sample store
 * (darwin-arm64: fcvtzs saturation, NaN 0; chroma through one float fma). angle/x0/y0 are functions of (n, t). */
function naiveStream(width:number,height:number,options:{angle:(n:number,t:number)=>number;x0:(n:number,t:number)=>number;y0:(n:number,t:number)=>number;backward:boolean;dither:boolean;perFrame:boolean;sar?:[number,number];aspect?:[number,number]}){
 const [sn,sd]=options.sar??[1,1],[an,ad]=options.aspect??[1,1];
 const xscale=sn>sd?Math.fround((sn*ad)/(sd*an)):1,yscale=sn>sd?1:Math.fround((an*sd)/(ad*sn)),dmax=darwinHypot(width/2,height/2);
 let dither=0,map:number[]=[];
 const build=(n:number,t:number)=>{
  let angle=options.angle(n,t);const x0=options.x0(n,t),y0=options.y0(n,t);
  angle=Number.isNaN(angle)?0:Math.min(Math.max(Math.fround(angle),0),Math.fround(Math.PI/2));
  map=[];for(let y=0;y<height;y++)for(let x=0;x<width;x++){const d=darwinHypot(Math.trunc((x-x0)*xscale),Math.trunc((y-y0)*yscale))/dmax,c=d>1?0:darwinCos(d*angle),f=d>1?0:c*c*c*c;map.push(Math.fround(options.backward?1/f:f));}
 };
 if(!options.perFrame)build(NaN,NaN);
 const next=()=>{if(!options.dither)return 0;const value=dither/4294967296;dither=(dither*1664525+1013904223)%4294967296;return value;};
 const store=(v:number)=>Number.isNaN(v)?0:v>=255?255:v<0?0:Math.trunc(v);
 return (input:VideoFrameData,n:number)=>{
  if(options.perFrame)build(n,Number(input.pts!.value)/25);
  const layout=pixelLayout(input.pixelFormat,width,height),rows:number[][]=[];
  if(input.pixelFormat==='rgb24'||input.pixelFormat==='bgr24'){const row:number[]=[];for(let y=0;y<height;y++)for(let x=0;x<width*3;x++){const d=next();row.push(store(Math.fround(input.planes[0]![y*input.linesizes[0]!+x]!*map[y*width+Math.floor(x/3)]!)+d));}rows.push(row);}
  else for(const [p,plane]of layout.planes.entries()){
   const chroma=p>0,hs=chroma&&plane.width<width?1:0,vs=chroma&&plane.height<height?1:0,row:number[]=[];
   for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){
    const d=next(),s=input.planes[p]![y*input.linesizes[p]!+x]!,f=map[(y<<vs)*width+(x<<hs)]!;
    // An infinite backward factor makes the fused and unfused sums the same infinity or NaN.
    row.push(store((chroma?Math.fround(Number.isFinite(f)?fusedMultiplyAdd(f,s-127,127,24):f*(s-127)+127):Math.fround(f*s))+d));
   }
   rows.push(row);
  }
  return rows;
 };
}
it('parses vignette options: defaults, positionals, the angle alias, mode/eval constants, dither, aspect and refusals',()=>{
 expect(parseVignetteOptions(null,false)).toEqual({name:'vignette',angle:'PI/5',x0:'w/2',y0:'h/2',backward:false,evalFrame:false,dither:true,aspect:{num:1,den:1}});
 expect(parseVignetteOptions(null,true).scopedRefusal).toMatch(/dither=1/);expect(parseVignetteOptions('dither=0',true).scopedRefusal).toBeUndefined();
 expect(parseVignetteOptions('PI/4:w/3:h/4:backward:frame:0:4/3',true)).toMatchObject({angle:'PI/4',x0:'w/3',y0:'h/4',backward:true,evalFrame:true,dither:false,aspect:{num:4,den:3}});
 expect(parseVignetteOptions('a=1:angle=2:a=3:mode=1:mode=forward:dither=off',true)).toMatchObject({angle:'3',backward:false,dither:false});
 expect(parseVignetteOptions('a=n/10:dither=0',true).scopedRefusal).toMatch(/n, t, pts or tb/);expect(parseVignetteOptions('a=random(0):dither=0',true).scopedRefusal).toMatch(/random/);
 expect(parseVignetteOptions('x0=w/2+tb:dither=0',false).scopedRefusal).toBeUndefined();
 for(const [text,message]of [['mode=2',/Result too large/],['eval=3',/Result too large/],['dither=2',/Invalid argument/],['aspect=-1',/Result too large/],['foo=1',/Option not found/],['angle=foo(',/Unable to parse expression for 'angle'/],['y0=h/2+',/Unable to parse expression for 'y0'/],['a=PI/r',/frame rate/],['a=time(0)',/clock/],['x0=sinh(1)',/sinh/],['enable=1',/timeline/],['threads=2',/generic option/]] as const)expect(()=>parseVignetteOptions(text,false),text).toThrow(message);
});
it('parses AV_OPT_TYPE_RATIONAL aspects through sscanf, integral values and double_to_rational',()=>{
 expect(parseVignetteAspect('aspect','16/9')).toEqual({num:16,den:9});expect(parseVignetteAspect('aspect',' 2:3')).toEqual({num:2,den:3});expect(parseVignetteAspect('aspect','0/5')).toEqual({num:0,den:5});
 expect(parseVignetteAspect('aspect','3')).toEqual({num:3,den:1});expect(parseVignetteAspect('aspect','0')).toEqual({num:0,den:1});expect(parseVignetteAspect('aspect','0.5')).toEqual({num:1,den:2});
 expect(parseVignetteAspect('aspect','1.37')).toEqual({num:137,den:100});expect(parseVignetteAspect('aspect','4/-2+4')).toEqual({num:2,den:1});
 expect(()=>parseVignetteAspect('aspect','1/0')).toThrow(/Result too large/);expect(()=>parseVignetteAspect('aspect','0/0')).toThrow(/Invalid argument/);expect(()=>parseVignetteAspect('aspect','1/-2')).toThrow(/Result too large/);
});
it('declares the native pix_fmts and runs its members with frame storage',()=>{
 expect(vignettePixelFormats).toEqual(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuv440p','rgb24','bgr24','gray']);
 expect(vignetteExecutableFormats).toEqual(['yuv444p','yuv422p','yuv420p','rgb24','bgr24','gray']);
});
it('matches an independent restatement of config_props, update_context, the dither and the pixel loops over several frames',()=>{
 const cases=[
  {text:'dither=0',options:{angle:()=>Math.PI/5,x0:()=>3.5,y0:()=>2.5,backward:false,dither:false,perFrame:false}},
  {text:'',options:{angle:()=>Math.PI/5,x0:()=>3.5,y0:()=>2.5,backward:false,dither:true,perFrame:false}},
  {text:'a=PI/2:mode=backward:x0=-3:y0=h',options:{angle:()=>Math.PI/2,x0:()=>-3,y0:()=>5,backward:true,dither:true,perFrame:false}},
  {text:'a=PI/8+n/10:x0=w/2+t*5:eval=frame',options:{angle:(n:number)=>Math.PI/8+n/10,x0:(_:number,t:number)=>3.5+t*5,y0:()=>2.5,backward:false,dither:true,perFrame:true}},
  {text:'a=2+0*n:dither=0',options:{angle:(n:number)=>2+0*n,x0:()=>3.5,y0:()=>2.5,backward:false,dither:false,perFrame:true}},
  {text:'a=-1:dither=0:aspect=1/2',options:{angle:()=>-1,x0:()=>3.5,y0:()=>2.5,backward:false,dither:false,perFrame:false,aspect:[1,2] as [number,number]}},
 ];
 let checked=0;
 for(const pixelFormat of ['yuv444p','yuv422p','yuv420p','rgb24','bgr24','gray'])for(const {text,options}of cases){
  const step=parseVignetteOptions(text,false),state=new VignetteState(step,{format:pixelFormat,width:7,height:5},{num:1n,den:25n},'darwin-arm64'),naive=naiveStream(7,5,options);
  for(let n=0;n<3;n++){
   const input=frame(pixelFormat,7,5,n*11+2,BigInt(n*2));
   if(state.evalFrame)state.update(input.pts!.value,n,{num:1n,den:25n});
   const output=vignetteVideoFrame(input,state,{maxFrameBytes:1<<16}),expected=naive(input,n);
   for(const [p,plane]of output.planes.entries())expect([...plane],`${pixelFormat}/${text}/frame ${n}/plane ${p}`).toEqual(expected[p]);
   checked++;
  }
 }
 // A non-square sample aspect ratio scales x (sar > 1) or y (sar < 1) by sar/aspect.
 for(const [sar,aspect]of [[[2,1],[1,1]],[[1,3],[2,1]],[[5,4],[3,2]]] as const){
  const step=parseVignetteOptions(`dither=0:aspect=${aspect[0]}/${aspect[1]}`,false),state=new VignetteState(step,{format:'gray',width:9,height:6,sampleAspectRatio:{num:BigInt(sar[0]),den:BigInt(sar[1])}},null,'darwin-arm64');
  const naive=naiveStream(9,6,{angle:()=>Math.PI/5,x0:()=>4.5,y0:()=>3,backward:false,dither:false,perFrame:false,sar:[...sar],aspect:[...aspect]}),input=frame('gray',9,6);
  expect([...vignetteVideoFrame(input,state,{maxFrameBytes:1<<16}).planes[0]!],sar.join('/')).toEqual(naive(input,0)[0]);checked++;
 }
 expect(checked).toBe(6*cases.length*3+3);
});
it('rejects unsupported layouts, mismatched links, budgets, malformed storage and cancellation explicitly',()=>{
 const step=parseVignetteOptions('dither=0',false);
 for(const pixelFormat of ['yuv410p','nv12','rgba','gbrp'])expect(()=>new VignetteState(step,{format:pixelFormat,width:4,height:4},null,'darwin-arm64'),pixelFormat).toThrow(/not implemented/);
 const state=new VignetteState(step,{format:'yuv420p',width:4,height:4},null,'darwin-arm64'),src=frame('yuv420p',4,4);
 expect(()=>vignetteVideoFrame(frame('yuv420p',6,4),state,{maxFrameBytes:1<<12})).toThrow('configured input link');
 expect(()=>vignetteVideoFrame(src,state,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>vignetteVideoFrame({...src,planes:[]},state,{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>vignetteVideoFrame({...src,linesizes:[0,2,2]},state,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>vignetteVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},state,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>vignetteVideoFrame(src,state,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans vignette on every path, refuses stateful configurations on the scoped paths before output, and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('vignette=dither=0,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['vignette','hflip']);
 expect(compileVideoFilterChain('vignette=dither=0').plan('rgba',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['vignette','rgb24']]);
 expect(()=>compileVideoFilterChain('vignette').plan('yuv420p',8,8)).toThrow(/dither=1/);
 expect(()=>compileVideoFilterGraph('[0:v]vignette=a=t:dither=0[o]').plan({format:'gray',width:8,height:8},[null])).toThrow(/actor and timed paths only/);
 const actors=createFrameActors('vignette=eval=frame:a=n',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['angle','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('vignette',command,argument),command).toThrow('vignette runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('gray',8,8)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.pixelFormat).toBe('gray');}finally{actors.dispose();}
});
