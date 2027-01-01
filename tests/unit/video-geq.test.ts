import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {createGeqInstance,geqExecutableFormats,geqFrame,geqOperator,geqRgbPixelFormats,geqYuvPixelFormats,parseGeqOptions} from '../../packages/avfilter/src/video-ops/geq.js';
import type {GeqStep} from '../../packages/avfilter/src/video-ops/geq.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7,pts=3n):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes:Uint8Array[]=[],linesizes:number[]=[];
 for(const [index,plane]of layout.planes.entries()){const stride=plane.rowBytes+((seed+index)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+seed*11+index*101+(i>>3)*13)&255;planes.push(data);linesizes.push(stride);}
 return {width,height,pixelFormat,planes,linesizes,pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{}};
};
const sample=(input:VideoFrameData,plane:number,x:number,y:number)=>input.planes[plane]![x+y*input.linesizes[plane]!]!;
const planeSize=(input:VideoFrameData,plane:number)=>{const layout=pixelLayout(input.pixelFormat,input.width,input.height);return layout.planes[plane]?{w:layout.planes[plane]!.width,h:layout.planes[plane]!.height}:null;};
/** getpix restated: clamp with Math.min/Math.max (NaN to the low bound), bilinear in exact BigInt fused arithmetic (the darwin-arm64
 * contraction) or per-operation rounding (linux-x64), nearest by truncation. */
const naivePixel=(input:VideoFrameData,plane:number,x:number,y:number,bilinear:boolean,fused:boolean)=>{
 const size=planeSize(input,plane);if(!size)return 0;
 const clamp=(v:number,hi:number)=>Number.isNaN(v)?0:Math.min(Math.max(v,0),hi);
 const cx=clamp(x,size.w-1),cy=clamp(y,size.h-1),xi=Math.floor(cx),yi=Math.floor(cy);
 if(!bilinear)return sample(input,plane,xi,yi);
 const xn=Math.min(xi+1,size.w-1),yn=Math.min(yi+1,size.h-1),fx=cx-xi,fy=cy-yi;
 const a=sample(input,plane,xi,yi),b=sample(input,plane,xn,yi),c=sample(input,plane,xi,yn),d=sample(input,plane,xn,yn);
 if(!fused)return (1-fy)*((1-fx)*a+fx*b)+fy*((1-fx)*c+fx*d);
 const fma=(p:number,q:number,r:number)=>fusedMultiplyAdd(p,q,r,53);
 return fma(1-fy,fma(1-fx,a,fx*b),fy*fma(1-fx,c,fx*d));
};
/** The summed-area value restated as a direct double sum over the rectangle [0, x] x [0, y], with the mirrored extension of
 * getpix_integrate_internal written as reflections of the coordinate. */
const naiveSum=(input:VideoFrameData,plane:number,x:number,y:number):number=>{
 const size=planeSize(input,plane);if(!size)return 0;
 const round=(v:number)=>{const f=Math.floor(v),d=v-f;return d>0.5||d===0.5&&f%2!==0?f+1:f;};
 const clamp=(v:number,lo:number,hi:number)=>Number.isNaN(v)?lo:Math.min(Math.max(v,lo),hi);
 const rect=(xi:number,yi:number):number=>{
  if(xi>size.w-1)return 2*rect(size.w-1,yi)-rect(2*(size.w-1)-xi,yi);
  if(yi>size.h-1)return 2*rect(xi,size.h-1)-rect(xi,2*(size.h-1)-yi);
  if(xi<0)return xi===-1?0:-rect(-xi-2,yi);
  if(yi<0)return yi===-1?0:-rect(xi,-yi-2);
  let total=0;for(let j=0;j<=yi;j++)for(let i=0;i<=xi;i++)total+=sample(input,plane,i,j);return total;
 };
 return rect(round(clamp(x,-size.w,2*size.w)),round(clamp(y,-size.h,2*size.h)));
};
/** The int conversion of slice_geq_filter: darwin fcvtzs (saturating) then the low byte. */
const store=(v:number)=>Number.isNaN(v)?0:v>=2**31?255:v<=-(2**31)?0:Math.trunc(v)&255;
it('parses geq options: aliases, positionals, fallbacks, the alpha default, interpolation constants and refusals',()=>{
 const yuv=parseGeqOptions('lum=X',false);
 expect(yuv).toEqual({name:'geq',expressions:['X','X','X','0'],rgb:false,bilinear:true,varying:false});
 expect(parseGeqOptions('X:Y',false).expressions).toEqual(['X','Y','Y','0']);
 expect(parseGeqOptions('lum_expr=1:cr_expr=3',false).expressions).toEqual(['1','3','3','0']);
 expect(parseGeqOptions('1:2:3:4',false).expressions).toEqual(['1','2','3','4']);
 // Positional order: lum, cb, cr, alpha, red, green, blue, interpolation.
 const rgb=parseGeqOptions('r=7',false);expect(rgb.rgb).toBe(true);expect(rgb.expressions).toEqual(['g(X,Y)','b(X,Y)','7','0']);
 expect(parseGeqOptions('green_expr=1:blue_expr=2:red_expr=3:alpha_expr=4',false).expressions).toEqual(['1','2','3','4']);
 for(const [text,bilinear]of [['lum=1:i=nearest',false],['lum=1:interpolation=n',false],['lum=1:i=b',true],['lum=1:i=0',false],['lum=1:i=bilinear',true],['lum=1:i=1',true]] as const)expect(parseGeqOptions(text,false).bilinear,text).toBe(bilinear);
 // b is blue_expr (not the bilinear constant) as an option name.
 expect(parseGeqOptions('b=5',false).expressions).toEqual(['g(X,Y)','5','r(X,Y)','0']);
 expect(()=>parseGeqOptions(null,false)).toThrow('A luminance or RGB expression is mandatory');
 expect(()=>parseGeqOptions('cb=1',false)).toThrow('A luminance or RGB expression is mandatory');
 expect(()=>parseGeqOptions('lum=1:g=2',false)).toThrow('Either YCbCr or RGB but not both must be specified');
 expect(()=>parseGeqOptions('r=1:cb=2',false)).toThrow('Either YCbCr or RGB but not both must be specified');
 expect(()=>parseGeqOptions('lum=1:i=2',false)).toThrow(/Result too large/);
 expect(()=>parseGeqOptions('lum=1:n=1',false)).toThrow(/Option not found/);
 expect(()=>parseGeqOptions('lum=foo(X)',false)).toThrow(/invalid expression/);
 expect(()=>parseGeqOptions('lum=p(X)',false)).toThrow(/invalid expression/);
 expect(()=>parseGeqOptions('r=lum(X,Y)',false)).toThrow(/invalid expression/);
 expect(()=>parseGeqOptions('lum=g(X,Y)',false)).toThrow(/invalid expression/);
 expect(()=>parseGeqOptions('lum=1:enable=1',false)).toThrow(/timeline/);
 expect(()=>parseGeqOptions('lum=1:threads=2',false)).toThrow(/generic option threads/);
 expect(()=>parseGeqOptions('lum=time(0)',false)).toThrow(/time/);
 expect(()=>parseGeqOptions('lum=print(X)',false)).toThrow(/print/);
 for(const name of ['sinh','cosh','tanh','atan','asin','acos'])expect(()=>parseGeqOptions(`lum=${name}(X)`,false),name).toThrow(new RegExp(name));
 expect(()=>parseGeqOptions(`lum=${'X+'.repeat(130)}1`,false)).toThrow(/evaluator's bounds/);
 // Sums: a plane may read its own sums and those of an earlier plane that sums itself; anything else is a NULL or stale table in Native.
 expect(parseGeqOptions('lum=lumsum(X,Y):cb=lumsum(X,Y)+psum(X,Y)',false).expressions[1]).toBe('lumsum(X,Y)+psum(X,Y)');
 expect(()=>parseGeqOptions('lum=cbsum(X,Y):cb=1',false)).toThrow(/sums of plane 1/);
 expect(()=>parseGeqOptions('lum=1:cb=lumsum(X,Y)',false)).toThrow(/sums of plane 0/);
 expect(()=>parseGeqOptions('lum=1:a=crsum(X,Y)',false)).toThrow(/sums of plane 2/);
 expect(()=>parseGeqOptions('r=gsum(X,Y)',false)).toThrow(/plane 2 reads the sums of plane 0/);
 // Frame-varying forms: accepted on the stateful paths, marked for the scoped paths.
 for(const text of ['lum=N','lum=T*2','lum=random(1)','lum=randomi(0,1,2)','lum=st(0,1)','lum=ld(3)','r=N'])expect(parseGeqOptions(text,false).varying,text).toBe(true);
 expect(parseGeqOptions('lum=N',true).scopedRefusal).toMatch(/actor and timed paths only/);
 expect(parseGeqOptions('lum=X*2+Y',true).scopedRefusal).toBeUndefined();
 // av_expr_parse strips whitespace before parsing: split names are the same calls and sums.
 expect(parseGeqOptions('lum=ran dom(1)*255',true).scopedRefusal).toMatch(/actor and timed paths only/);
 for(const text of ['lum=s t(0,1)','lum=l\td(0)','lum=random i(0,1,2)'])expect(parseGeqOptions(text,false).varying,text).toBe(true);
 expect(()=>parseGeqOptions('lum=ti me(0)*0+5',false)).toThrow(/'time'/);
 expect(()=>parseGeqOptions('lum=pr\nint(X)',false)).toThrow(/'print'/);
 expect(()=>parseGeqOptions('lum=sin h(X)',false)).toThrow(/sinh/);
 expect(()=>parseGeqOptions('lum=a cos(X/9)',false)).toThrow(/acos/);
 expect(()=>parseGeqOptions('lum=1:cb=lum sum(X,Y)',false)).toThrow(/sums of plane 0/);
 expect(parseGeqOptions('lum=lum sum(X,Y)/(X+1):cb=128:cr=128',false).expressions[0]).toBe('lum sum(X,Y)/(X+1)');
});
it('declares the native lists, executable members and example forms',()=>{
 expect(geqYuvPixelFormats.slice(0,10)).toEqual(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuv440p','yuva444p','yuva422p','yuva420p','gray']);
 expect(geqYuvPixelFormats).toHaveLength(41);expect(geqRgbPixelFormats).toHaveLength(12);
 expect([...geqExecutableFormats].sort()).toEqual(['gbrp','gray','yuv420p','yuv422p','yuv444p','yuva420p']);
 expect(geqOperator.formats!(parseGeqOptions('lum=1',false))).toBe(geqYuvPixelFormats);expect(geqOperator.formats!(parseGeqOptions('g=1',false))).toBe(geqRgbPixelFormats);
 expect(videoOperator('geq')).toBe(geqOperator);
});
it('runs the geq kernel like a per-sample restatement of getpix and the integrals on every executable format',()=>{
 const expressions:readonly string[]=['p(X*1.37-0.6,Y*0.71+0.2)','lum(X/2.5,Y+0.5)+cb(X+0.25,Y/3)/2','p(X-W,Y*3)+alpha(X,Y)','psum(X+1.5,Y-0.5)/(X+2)','lumsum(X*2-3,Y*2-4)/9','psum(X-2*W,Y+2*H)/17+psum(0/0,Y)'];
 let checked=0;
 for(const format of geqExecutableFormats)for(const [width,height]of [[7,5],[6,4],[1,1],[9,2]] as const)for(const text of expressions)for(const bilinear of [true,false])for(const arithmetic of ['aarch64','x86_64'] as const){
  const rgb=format==='gbrp',source=text.replaceAll('lumsum',rgb?'gsum':'lumsum').replace(/\blum\(/g,rgb?'g(':'lum(').replace(/\bcb\(/g,rgb?'b(':'cb(');
  const input=frame(format,width,height,width+height+checked),options=rgb?`r=${source}:g=${source}:b=${source}`:`lum=${source}:a=${source}`;
  let step:GeqStep;try{step=parseGeqOptions(`${options}:i=${bilinear?'bilinear':'nearest'}`,true);}catch(error){if(/sums of plane/.test((error as Error).message))continue;throw error;}
  const output=geqFrame(input,step,{maxFrameBytes:1<<16,arithmetic});
  const layout=pixelLayout(format,width,height);
  for(const [plane,{width:w,height:h}]of layout.planes.entries()){
   const value=(X:number,Y:number)=>{
    const f2:Record<string,(a:number,b:number)=>number>={};const names=rgb?['g','b','r','alpha','p']:['lum','cb','cr','alpha','p'];
    names.forEach((name,index)=>{const source=index===4?plane:index;f2[name]=(a,b)=>naivePixel(input,source,a,b,bilinear,arithmetic==='aarch64');f2[(rgb&&index<3?['gsum','bsum','rsum'][index]:['lumsum','cbsum','crsum','alphasum','psum'][index])!]=(a,b)=>naiveSum(input,source,a,b);});
    if(!rgb)f2.alphasum=(a,b)=>naiveSum(input,3,a,b);else f2.alphasum=(a,b)=>naiveSum(input,3,a,b);
    f2.psum=(a,b)=>naiveSum(input,plane,a,b);
    return compileExpression(step.expressions[plane]!,{numericProfile:arithmetic==='aarch64'?'darwin-arm64':'linux-x64',constants:['X','Y','W','H','N','SW','SH','T'],functions2:f2})([X,Y,w,h,0,w/width,h/height,0.12]);
   };
   for(let y=0;y<h;y++)for(let x=0;x<w;x++)expect(output.planes[plane]![x+y*output.linesizes[plane]!],`${format}/${width}x${height}/${text}/${bilinear}/${arithmetic}/${plane}/${x},${y}`).toBe(store(value(x,y)));
  }
  checked++;
 }
 expect(checked).toBeGreaterThan(400);
});
it('keeps one expression state per slice job across frames, as the per-job AVExpr copies of Native do',()=>{
 const step=parseGeqOptions('lum=st(0,ld(0)+1):cb=N*7+T*25:cr=random(2)*255',false),input=frame('yuv420p',5,7);
 for(const threads of [1,2,3,16]){
  const instance=createGeqInstance(step,{num:1n,den:25n}),outputs=[0n,1n,2n].map(pts=>instance.frame({...input,pts:{value:pts,timeBase:{num:1n,den:25n}}},{maxFrameBytes:1<<16,filterThreads:threads}));
  // Restatement: each job counts its own samples from zero and never sees another job's rows.
  const counters=new Map<number,number>();
  for(const [n,output]of outputs.entries()){
   const jobs=Math.min(7,threads);
   for(let job=0;job<jobs;job++){const start=Math.floor(7*job/jobs),end=Math.floor(7*(job+1)/jobs);for(let y=start;y<end;y++)for(let x=0;x<5;x++){const count=(counters.get(job)??0)+1;counters.set(job,count);expect(output.planes[0]![x+y*output.linesizes[0]!],`${threads}/${n}/${x},${y}`).toBe(count&255);}}
   for(let y=0;y<4;y++)for(let x=0;x<3;x++)expect(output.planes[1]![x+y*output.linesizes[1]!]).toBe((n*7+n)&255);
  }
  // The generator restarts in every job: with one job per chroma row, every row repeats the first row's values.
  const chromaJobs=Math.min(4,threads),first=outputs[0]!.planes[2]!,stride=outputs[0]!.linesizes[2]!;
  if(chromaJobs===4)for(let y=1;y<4;y++)for(let x=0;x<3;x++)expect(first[x+y*stride]).toBe(first[x]);
 }
});
it('rejects unsupported layouts, budgets, malformed storage and cancellation explicitly',()=>{
 const step=parseGeqOptions('lum=lum(X,Y)',true);
 expect(()=>geqFrame(frame('rgb24',4,4),step,{maxFrameBytes:1<<16})).toThrow(/rgb24/);
 expect(()=>geqFrame(frame('gbrp',4,4),step,{maxFrameBytes:1<<16})).toThrow(/gbrp/);
 expect(()=>geqFrame(frame('yuv420p',4,4),step,{maxFrameBytes:10})).toThrow(/allocation limit/);
 const bad=frame('yuv420p',4,4);expect(()=>geqFrame({...bad,linesizes:[1,2,2]},step,{maxFrameBytes:1<<16})).toThrow(/stride or storage/);
 expect(()=>geqFrame({...bad,planes:bad.planes.slice(0,2)},step,{maxFrameBytes:1<<16})).toThrow(/plane count/);
 const controller=new AbortController();controller.abort();expect(()=>geqFrame(bad,step,{maxFrameBytes:1<<16,signal:controller.signal})).toThrow();
 expect(()=>geqFrame(bad,parseGeqOptions('lum=N',true),{maxFrameBytes:1<<16})).toThrow(/actor and timed paths only/);
 expect(()=>geqFrame(bad,{...step,expressions:['1','1'] as never},{maxFrameBytes:1<<16})).toThrow(/Invalid geq settings/);
});
it('plans geq on every path, refuses frame-varying expressions on the scoped paths and refuses runtime commands',async()=>{
 const input=frame('yuv420p',6,4,3,0n);
 const plan=compileVideoFilterChain('geq=lum=255-lum(X\\,Y)').plan('yuv420p',6,4);expect(plan.pixelFormat).toBe('yuv420p');
 const out=plan.apply(input,{maxFrameBytes:1<<16,maxStateBytes:plan.stateBytes});expect(out.planes[0]![0]).toBe(255-sample(input,0,0,0));
 expect(()=>compileVideoFilterChain('geq=lum=N').plan('yuv420p',6,4)).toThrow(/actor and timed paths only/);
 expect(compileVideoFilterGraph('[0:v]geq=r=r(X\\,Y)[o]').plan({format:'rgb24',width:8,height:6},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gbrp');
 expect(()=>compileVideoFilterGraph('[0:v]geq=lum=random(0)[o]').plan({format:'yuv420p',width:8,height:6},[null])).toThrow('actor and timed paths only');
 expect(geqOperator.refusesCommands).toBe(true);expect(geqOperator.stateful!(parseGeqOptions('lum=N',false))).toBe(true);expect(geqOperator.stateful!(parseGeqOptions('lum=X',false))).toBe(false);
 const actors=createFrameActors('geq=lum=N*10',{maxSteps:256,maxQueuedFrames:4,maxQueuedBytes:1<<16,maxFrameBytes:1<<14,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:6,height:4}}]});
 try{for(const pts of [0n,1n])actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:{...input,pts:{value:pts,timeBase:{num:1n,den:25n}}}});actors.endInput(0,-541478725,2n);
  const values:number[]=[];for(;;){const result=await actors.readFrame(0);if(result.code!==0)break;values.push(result.event!.frame.planes[0]![0]!);}expect(values).toEqual([0,10]);}finally{actors.dispose();}
});
