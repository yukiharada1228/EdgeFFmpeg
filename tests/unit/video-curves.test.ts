import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {curvesGraphs,curvesLut,curvesOperator,curvesPixelFormats,curvesPresetNames,curvesStrtod,curvesVideoFrame,parseCurvesOptions,parseCurvesPoints} from '../../packages/avfilter/src/video-ops/curves.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of vf_curves.c interpolate()/interpolate_pchip() as matrix[n][3] C code, with the reference
 * build's contracted sites (fmsub in the tridiagonal solve, fmadd in the spline polynomial, the n==2 pchip line, the
 * edge-case numerator and the vectorised Hermite halves) spelled out as single-rounding FMAs. */
type Point={x:number;y:number};
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
const cvt=(v:number)=>Number.isNaN(v)?0:Math.max(-2147483648,Math.min(2147483647,Math.trunc(v)));
const clamp=(v:number,bits:number)=>Math.min((1<<bits)-1,Math.max(0,v));
const naiveNatural=(pts:readonly Point[],bits:number)=>{
 const size=1<<bits,scale=size-1,out=new Array<number>(size).fill(0),n=pts.length,CLIP=(v:number)=>clamp(cvt(v),bits);
 if(n===0)return out.map((_,i)=>i);if(n===1)return out.fill(CLIP(pts[0]!.y*scale));
 const matrix=Array.from({length:n},()=>[0,0,0]),h:number[]=[],r=new Array<number>(n).fill(0);
 for(let i=0;i<n-1;i++)h.push(pts[i+1]!.x-pts[i]!.x);
 for(let i=1;i<n-1;i++)r[i]=6*((pts[i+1]!.y-pts[i]!.y)/h[i]!-(pts[i]!.y-pts[i-1]!.y)/h[i-1]!);
 matrix[0]![1]=1;matrix[n-1]![1]=1;
 for(let i=1;i<n-1;i++)matrix[i]=[h[i-1]!,2*(h[i-1]!+h[i]!),h[i]!];
 for(let i=1;i<n;i++){const row=matrix[i]!,den=fma(-row[0]!,matrix[i-1]![2]!,row[1]!),k=den?1/den:1;row[2]=row[2]!*k;r[i]=fma(-row[0]!,r[i-1]!,r[i]!)*k;}
 for(let i=n-2;i>=0;i--)r[i]=fma(-matrix[i]![2]!,r[i+1]!,r[i]!);
 for(let i=0;i<cvt(pts[0]!.x*scale);i++)out[i]=CLIP(pts[0]!.y*scale);
 for(let i=0;i<n-1;i++){
  const yc=pts[i]!.y,yn=pts[i+1]!.y,b=(yn-yc)/h[i]!-h[i]!*r[i]!/2-h[i]!*(r[i+1]!-r[i]!)/6,c=r[i]!/2,d=(r[i+1]!-r[i]!)/(6*h[i]!),x0=cvt(pts[i]!.x*scale),x1=cvt(pts[i+1]!.x*scale);
  for(let x=x0;x<=x1;x++){const xx=(x-x0)/scale;out[x]=CLIP(fma(d*xx*xx,xx,fma(c*xx,xx,fma(b,xx,yc)))*scale);}
 }
 for(let i=cvt(pts[n-1]!.x*scale);i<size;i++)out[i]=CLIP(pts[n-1]!.y*scale);
 return out;
};
const sgn=(v:number)=>v>0?1:v<0?-1:0;
const naivePchip=(pts:readonly Point[],bits:number)=>{
 const size=1<<bits,scale=size-1,out=new Array<number>(size).fill(0),n=pts.length,CLIP=(v:number)=>clamp(cvt(v),bits);
 if(n===0)return out.map((_,i)=>i);if(n===1)return out.fill(CLIP(pts[0]!.y*scale));
 const X=pts.map(p=>p.x*scale),F=pts.map(p=>p.y*scale),H=X.slice(1).map((x,i)=>x-X[i]!),M=H.map((h,i)=>(F[i+1]!-F[i]!)/h);
 if(n===2){const b=fma(-X[0]!,M[0]!,F[0]!);return out.map((_,i)=>{const v=fma(i,M[0]!,b),t=Number.isNaN(v)?0n:BigInt(Math.trunc(Math.max(-9.2e18,Math.min(9.2e18,v))));return clamp(Number(BigInt.asIntN(32,t)),bits);});}
 const edge=(h0:number,h1:number,m0:number,m1:number)=>{const d=fma(2*h0+h1,m0,-(h0*m1))/(h0+h1);return sgn(d)!==sgn(m0)?0:sgn(m0)!==sgn(m1)&&Math.abs(d)>3*Math.abs(m0)?3*m0:d;};
 const D=new Array<number>(n).fill(0);
 for(let i=0;i<n-2;i++)D[i+1]=sgn(M[i+1]!)!==sgn(M[i]!)||M[i+1]===0||M[i]===0?0:(3*H[i+1]!+3*H[i]!)/((2*H[i+1]!+H[i]!)/M[i]!+(H[i+1]!+2*H[i]!)/M[i+1]!);
 D[0]=edge(H[0]!,H[1]!,M[0]!,M[1]!);D[n-1]=edge(H[n-2]!,H[n-3]!,M[n-2]!,M[n-3]!);
 const half=(x:number,f:number,d:number)=>fma(fma(3,x*x,-2*(x*x*x)),f,d*(x*x*x-x*x));
 let x=0;
 while(x<X[0]!){out[x]=CLIP(F[0]!);x++;}
 for(let i=0;i<n-1;i++)for(;x<X[i+1]!;x++){const t=(x-X[i]!)/H[i]!;out[x]=CLIP(half(1-t,F[i]!,-H[i]!*D[i]!)+half(t,F[i+1]!,H[i]!*D[i+1]!));}
 for(;x>0&&x<size;x++)out[x]=CLIP(F[n-1]!);
 return out;
};
const points=(text:string)=>text.trim().split(/\s+/).map(pair=>{const [x,y]=pair.split('/').map(Number);return {x:x!,y:y!};});
const rand=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
it('parses av_strtod forms and key point strings like parse_points_str',()=>{
 expect(curvesStrtod('0.5/1',0)).toEqual({value:0.5,next:3});expect(curvesStrtod('  .25x',0)).toEqual({value:0.25,next:5});expect(curvesStrtod('abc',1)).toEqual({value:0,next:1});
 expect(curvesStrtod('500m',0)).toEqual({value:0.5,next:4});expect(curvesStrtod('1Ki',0)).toEqual({value:1024,next:3});expect(curvesStrtod('1B',0)).toEqual({value:8,next:2});expect(curvesStrtod('-6dB',0).value).toBeCloseTo(0.501187,6);
 expect(curvesStrtod('0x1p-1',0)).toEqual({value:1e-12,next:4});expect(curvesStrtod('0x',0)).toEqual({value:0,next:1});expect(curvesStrtod('-0x1p-1',0)).toEqual({value:-0.5,next:7});
 expect(curvesStrtod('inf',0).value).toBe(Infinity);expect(curvesStrtod('-Infinity',0).value).toBe(-Infinity);expect(curvesStrtod('nan(12)',0)).toEqual({value:NaN,next:7});expect(curvesStrtod('1E',0)).toEqual({value:1e18,next:2});expect(curvesStrtod('1e',0)).toEqual({value:1,next:1});
 expect(parseCurvesPoints('0/0 0.5/0.4 1/1',256)).toEqual([{x:0,y:0},{x:0.5,y:0.4},{x:1,y:1}]);expect(parseCurvesPoints('0;0,1;1 ',256)).toEqual([{x:0,y:0},{x:1,y:1}]);
 expect(parseCurvesPoints(null,256)).toEqual([]);expect(parseCurvesPoints('',256)).toEqual([]);expect(parseCurvesPoints('0/0 0.004/1',256)).toHaveLength(2);expect(parseCurvesPoints('0/0 0.004/1',512)).toHaveLength(2);
 for(const [text,message]of [['0/0 0.5/1.1','Invalid key point coordinates (0.500000;1.100000), x and y must be in the [0;1] range.'],['0/0 0.5/inf','(0.500000;inf)'],['0/0 0.001/1','are too close from each other'],['0/0 0.5/0.5 0.4/1','not strictly increasing'],['abc','Key point coordinates (0.000000;0.000000) and (0.000000;0.000000)'],['0/0 1/1  ','too close'],['nan/0 1/1','NaN key point coordinates']] as const)expect(()=>parseCurvesPoints(text,256),text).toThrow(message);
 expect(()=>parseCurvesPoints('0/0 0.003/1',65536)).not.toThrow();expect(()=>curvesLut(null,17,'natural')).toThrow('depth');
});
it('parses curves options: presets, aliases, all, empty strings, positionals, interp and refusals like curves_init',()=>{
 const identity=Array.from({length:256},(_,i)=>i);
 const none=parseCurvesOptions(null);expect(none).toEqual({name:'curves',interp:'natural',points:[null,null,null,null],luts:[identity,identity,identity]});expect(Object.isFrozen(none)&&Object.isFrozen(none.luts[0])&&Object.isFrozen(none.points)).toBe(true);
 expect(parseCurvesOptions('vintage').points).toEqual(['0/0.11 0.42/0.51 1/0.95','0/0 0.50/0.48 1/1','0/0.22 0.49/0.44 1/0.8',null]);
 expect(parseCurvesOptions('preset=darker').points).toEqual([null,null,null,'0/0 0.5/0.4 1/1']);expect(parseCurvesOptions('preset=darker+2').points[3]).toBe('0/0 0.4/0.5 1/1');expect(parseCurvesOptions('preset=8').points[3]).toBe('0/1 1/0');
 expect(parseCurvesOptions('none:0/1 1/0').points).toEqual([null,null,null,'0/1 1/0']);expect(parseCurvesOptions('none:m=0/1 1/0:master=0/0 1/1').points[3]).toBe('0/0 1/1');
 expect(parseCurvesOptions('r=0/1 1/0:red=0/0 1/1:g=0.5/0.5:blue=0/1 1/1').points).toEqual(['0/0 1/1','0.5/0.5','0/1 1/1',null]);
 expect(parseCurvesOptions('all=0/1 1/0:g=0/0 1/1').points).toEqual(['0/1 1/0','0/0 1/1','0/1 1/0',null]);
 expect(parseCurvesOptions('preset=cross_process:all=0/0.1 1/0.9').points).toEqual(['0/0.1 1/0.9','0/0.1 1/0.9','0/0.1 1/0.9',null]);
 expect(parseCurvesOptions('preset=vintage:r=').points[0]).toBe('');expect(parseCurvesOptions('preset=vintage:r=').luts[0]).toEqual(identity);expect(parseCurvesOptions('master=:preset=negative').points[3]).toBe('');
 expect(parseCurvesOptions('interp=pchip').interp).toBe('pchip');expect(parseCurvesOptions('interp=1').interp).toBe('pchip');expect(parseCurvesOptions('interp=natural').interp).toBe('natural');expect(()=>parseCurvesOptions('none:::::::pchip')).toThrow('psfile');
 const negative=parseCurvesOptions('preset=negative').luts[0];expect(negative[0]).toBe(255);expect(negative[255]).toBe(0);expect(negative).toEqual(naiveNatural(points('0/1 1/0'),8));
 for(const [options,message]of [['preset=11','Invalid curves preset'],['preset=-1','Invalid curves preset'],['preset=foo','Invalid curves preset'],['interp=2','Invalid curves interp'],['psfile=a.acv','psfile loading is not implemented'],['plot=a.plt','plot output is not implemented'],['enable=1','timeline'],['foo=1','Unsupported curves option'],['r=0/0 0.5/1.1','Invalid key point coordinates'],['m=0/0 0.001/1','too close'],['none::::::::pchip:x','Missing filter option name']] as const)expect(()=>parseCurvesOptions(options),options).toThrow(message);
 expect(curvesPresetNames).toEqual(['none','color_negative','cross_process','darker','increase_contrast','lighter','linear_contrast','medium_contrast','negative','strong_contrast','vintage']);
 expect(curvesPixelFormats).toEqual('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le'.split(' '));expect(curvesOperator.formats!(none)).toBe(curvesPixelFormats);expect(Object.isFrozen(curvesPixelFormats)).toBe(true);
 expect(videoOperator('curves')).toBe(curvesOperator);expect(curvesOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(curvesOperator.timeline).toBeUndefined();expect(curvesOperator.geometryCommands).toBeUndefined();
});
it('builds natural spline and pchip graphs like the naive restatement at eight and sixteen bits, and composes master',()=>{
 const rnd=rand(3);let checked=0;
 const sets=['0/0 0.5/0.4 1/1','0.129/1 0.466/0.498 0.725/0','0/0 0.25/0.156 0.501/0.501 0.686/0.745 1/1','0/0.11 0.42/0.51 1/0.95','0.5/0.5','0.2/0.3 0.8/1','0/1 1/0','0.35/0.4 0.6/0.3','0/0.6 0.1/0.2 0.3/0.8 0.6/0.3 0.7/0.4 0.8/0.4 1/0','0/0 0.004/1 0.5/0.5 1/0','0.4/0.6 0.45/0.85 0.5/0.4 0.85/0.4 0.9/0.4'];
 for(let k=0;k<150;k++){const n=1+Math.floor(rnd()*7),xs=[...new Set(Array.from({length:n},()=>Math.round(rnd()*1000)/1000))].sort((a,b)=>a-b);sets.push(xs.map(x=>`${x}/${Math.round(rnd()*1000)/1000}`).join(' '));}
 for(const text of sets){let pts:readonly Point[];try{pts=parseCurvesPoints(text,256);}catch{continue;}
  expect([...curvesLut(text,8,'natural')],text).toEqual(naiveNatural(pts,8));expect([...curvesLut(text,8,'pchip')],text).toEqual(naivePchip(pts,8));checked++;}
 expect(checked).toBeGreaterThan(100);
 for(const text of sets.slice(0,6)){const pts=parseCurvesPoints(text,65536);expect([...curvesLut(text,16,'natural')],text).toEqual(naiveNatural(pts,16));expect([...curvesLut(text,16,'pchip')],text).toEqual(naivePchip(pts,16));}
 expect([...curvesLut(null,10,'pchip')]).toEqual(Array.from({length:1024},(_,i)=>i));expect([...curvesLut('0.5/0.5',10,'natural')]).toEqual(new Array(1024).fill(511));
 const step=parseCurvesOptions('r=0/0.2 1/0.8:b=0/1 1/0:master=0/0 0.5/0.7 1/1:interp=pchip'),master=naivePchip(points('0/0 0.5/0.7 1/1'),8);
 expect(step.luts).toEqual([naivePchip(points('0/0.2 1/0.8'),8).map(v=>master[v]),master,naivePchip(points('0/1 1/0'),8).map(v=>master[v])]);
 const graphs=curvesGraphs(step.points,16,'pchip'),master16=naivePchip(points('0/0 0.5/0.7 1/1'),16);expect([...graphs[1]]).toEqual(master16);
});
const maps:Record<string,readonly [number,number,number,number]>={rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]};
const naiveApply=(input:VideoFrameData,luts:readonly (readonly number[])[])=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 if(input.pixelFormat==='gbrp'){for(const [plane,lut]of [[0,luts[1]],[1,luts[2]],[2,luts[0]]] as const)for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++)out[layout.planes[plane]!.offset+y*layout.planes[plane]!.rowBytes+x]=lut![input.planes[plane]![y*input.linesizes[plane]!+x]!]!;}
 else{const [ro,go,bo,ao]=maps[input.pixelFormat]!,bpp=layout.planes[0]!.rowBytes/input.width;
  for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){const s=y*input.linesizes[0]!+x*bpp,o=y*layout.planes[0]!.rowBytes+x*bpp,src=input.planes[0]!;out[o+ro]=luts[0]![src[s+ro]!]!;out[o+go]=luts[1]![src[s+go]!]!;out[o+bo]=luts[2]![src[s+bo]!]!;if(bpp===4)out[o+ao]=src[s+ao]!;}}
 return layout.planes.map(p=>[...out.subarray(p.offset,p.offset+p.bytes)]);
};
it('applies the graphs like filter_slice_packed/planar on every executable layout, passing alpha through',()=>{
 for(const pixelFormat of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const)for(const [width,height]of [[7,5],[4,2]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const options of ['preset=vintage','preset=color_negative:interp=pchip','r=0/0.2 1/0.8:g=0.5/0.5:b=0/1 1/0','all=0/0 0.3/0.6 1/1:master=0/0.1 1/0.9','']){
   const step=parseCurvesOptions(options),actual=curvesVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.pts).not.toBe(input.pts);
   expect(actual.planes.map(p=>[...p]),[pixelFormat,options].join('/')).toEqual(naiveApply(input,step.luts));
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseCurvesOptions('preset=vintage');
 for(const pixelFormat of ['gray','yuv420p','nv12','rgb48le','rgba64le','0rgb','rgb0','gbrap','gbrp10le','gbrap16le'])expect(()=>curvesVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('rgb24',3,2),planar=frame('gbrp',3,2);
 expect(()=>curvesVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>curvesVideoFrame(src,step,{maxFrameBytes:Number.NaN})).toThrow('allocation limit');expect(()=>curvesVideoFrame({...src,planes:src.planes.slice(0,0)},step,{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>curvesVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>curvesVideoFrame({...planar,linesizes:[3,3,1]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>curvesVideoFrame({...src,planes:[new Uint8Array(100)],linesizes:[9]},step,{maxFrameBytes:64})).toThrow('input plane storage');
 expect(()=>curvesVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>curvesVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans curves on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('curves=preset=vintage,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','curves','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('yuv420p',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(192);
 expect(compileVideoFilterChain('curves').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['curves','rgb24']]);
 expect(compileVideoFilterChain('curves').plan('yuva420p',8,8).stages.map(stage=>stage.pixelFormat)).toEqual(['argb','argb']);
 expect(compileVideoFilterGraph('[0:v]curves=preset=negative[o]').plan({format:'gbrp',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gbrp');
 expect(()=>compileVideoFilterChain('format=rgb48le,curves').plan('rgb24',8,8)).toThrow();
 const actors=createFrameActors('curves=preset=vintage',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'rgb24',width:8,height:8}}]});
 try{for(const [command,argument]of [['preset','negative'],['master','0/1 1/0'],['r','0/0 1/1'],['interp','pchip'],['plot','a'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('curves',command,argument),command).toThrow('curves runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('rgb24',8,8,3)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(192);}finally{actors.dispose();}
});
