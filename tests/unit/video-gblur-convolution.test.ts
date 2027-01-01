import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {gblurExecutableFormats,gblurOperator,gblurParams,gblurPixelFormats,gblurVideoFrame,parseGblurOptions} from '../../packages/avfilter/src/video-ops/gblur.js';
import type {GblurStep} from '../../packages/avfilter/src/video-ops/gblur.js';
import {convolutionOperator,convolutionOutput,convolutionPlane,convolutionVideoFrame,matrixTokens,parseConvolutionOptions,scanMatrixInteger} from '../../packages/avfilter/src/video-ops/convolution.js';
import type {ConvolutionStep} from '../../packages/avfilter/src/video-ops/convolution.js';
import {convolutionEdgeExecutableFormats,convolutionEdgePixelFormats} from '../../packages/avfilter/src/video-ops/convolution-edges.js';
const f=Math.fround;
/** Padded planes with odd strides, noise plus 0/255 runs. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+width*131+height;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%11<2?0:i%11<4?255:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const tight=(output:VideoFrameData)=>{const layout=pixelLayout(output.pixelFormat,output.width,output.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(output.planes[index]!.subarray(y*output.linesizes[index]!,y*output.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
/** a*b+c with one rounding (the exact BigInt FMA) or two, infinities passed through. */
const madd=(contracts:boolean)=>(a:number,b:number,c:number)=>!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c)?f(a*b+c):contracts?fusedMultiplyAdd(a,b,c,24):f(f(a*b)+c);
/** Independent restatement of vf_gblur.c for one plane held as rows of numbers: set_params, horiz_slice_c, verti_slice_c with
 * its literal 8-column groups and remainder, postscale_c and lrintf (nearest even via the binary64 tie test). */
const naiveGblurPlane=(rows:number[][],sigma:number,sigmaV:number,steps:number,contracts:boolean)=>{
 const params=(s:number)=>{const lambda=f(s*s)/(2*steps),nu=(1+2*lambda-Math.sqrt(1+4*lambda))/(2*lambda);const normal=(v:number)=>Number.isFinite(v)&&v!==0&&Math.abs(v)>=1.1754943508222875e-38;const post=f(nu/lambda>=0?Math.pow(nu/lambda,steps):NaN),bound=f(1/(1-nu)),n=f(nu);return {post:normal(post)?post:1,bound:normal(bound)?bound:1,nu:normal(n)?n:0};};
 const h=params(sigma),v=params(sigmaV<0?sigma:sigmaV),fma=madd(contracts),height=rows.length,width=rows[0]!.length;
 for(const row of rows)for(let s=0;s<steps;s++){row[0]=f(row[0]!*h.bound);for(let x=1;x<width;x++)row[x]=fma(h.nu,row[x-1]!,row[x]!);row[width-1]=f(row[width-1]!*h.bound);for(let x=width-1;x>0;x--)row[x-1]=fma(h.nu,row[x]!,row[x-1]!);}
 const aligned=(width>>3)<<3;
 const columns=(begin:number,end:number,group:number)=>{for(let x=begin;x<end;x+=group)for(let s=0;s<steps;s++){
  for(let k=0;k<group;k++)rows[0]![x+k]=f(rows[0]![x+k]!*v.bound);
  for(let y=1;y<height;y++)for(let k=0;k<group;k++)rows[y]![x+k]=fma(v.nu,rows[y-1]![x+k]!,rows[y]![x+k]!);
  for(let k=0;k<group;k++)rows[height-1]![x+k]=f(rows[height-1]![x+k]!*v.bound);
  for(let y=height-1;y>0;y--)for(let k=0;k<group;k++)rows[y-1]![x+k]=fma(v.nu,rows[y]![x+k]!,rows[y-1]![x+k]!);
 }};
 columns(0,aligned,8);columns(aligned,width,1);
 const post=f(h.post*v.post);
 return rows.map(row=>row.map(value=>{let p=f(value*post);if(!(p>0))p=0;if(p>255)p=255;const r=Math.round(p);return r-p===0.5&&r%2!==0?r-1:r;}));
};
const naiveGblur=(input:VideoFrameData,step:GblurStep,contracts:boolean)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const rows=Array.from({length:plane.height},(_,y)=>Array.from(input.planes[index]!.subarray(y*input.linesizes[index]!,y*input.linesizes[index]!+plane.width)));
  const result=step.planes&1<<index?naiveGblurPlane(rows,step.sigma,step.sigmaV,step.steps,contracts):rows;
  result.forEach((row,y)=>out.set(row,plane.offset+y*plane.rowBytes));
 }
 return out;
};
/** Independent restatement of the eight-bit filter_slice for one plane: the literal left / middle / right split, the setup_*
 * pointers taken once for the middle run, the 16-column groups of filter_column (kept inside the plane) and the
 * wrapped unsigned sum written as BigInt modulo 2^32. */
const naiveConvolution=(input:VideoFrameData,step:ConvolutionStep,contracts:boolean)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 const mirror=(x:number,w:number)=>{if(w===0)return 0;let v=x;while(v<0||v>w)v=v<0?-v:2*w-v;return v;};
 for(const [index,plane]of layout.planes.entries()){
  const settings=step.planes[index]!,src=input.planes[index]!,stride=input.linesizes[index]!,{width,height}=plane,at=(x:number,y:number)=>src[y*stride+x]!;
  const put=(x:number,y:number,sum:bigint)=>{out[plane.offset+y*plane.rowBytes+x]=convolutionOutput(Number(BigInt.asIntN(32,sum)),settings.rdiv,settings.bias,contracts);};
  if(settings.copy){for(let y=0;y<height;y++)for(let x=0;x<width;x++)out[plane.offset+y*plane.rowBytes+x]=at(x,y);continue;}
  const radius=settings.size>>1,m=settings.matrix.map(BigInt),column=settings.mode===2,sizew=column?height:width,sizeh=column?width:height;
  const left=Math.min(radius,sizew),right=Math.max(left,sizew-radius);
  // pointers: for square/row, a list of [dx, yRow]; for column, a list of [xCol(unused), yRow].
  const sample=(line:number,pos:number,basePos:number,offset:number)=>{
   // line: the row (square/row) or column (column); pos: position along the run; basePos: the setup position.
   let sum=0n;
   if(settings.mode===0){const s=settings.size;for(let i=0;i<s*s;i++)sum+=BigInt(at(mirror(basePos+i%s-radius,width-1)+offset,mirror(line+Math.floor(i/s)-radius,height-1)))*m[i]!;}
   else if(settings.mode===1){for(let i=0;i<settings.size;i++)sum+=BigInt(at(mirror(basePos+i-radius,width-1)+offset,line))*m[i]!;}
   else for(let i=0;i<settings.size;i++)sum+=BigInt(at(line,mirror(basePos+i-radius,height-1)+offset))*m[i]!;
   return sum&0xffffffffn;
  };
  for(let y=0;y<sizeh;y+=column?16:1){
   const lines=column?Array.from({length:Math.min(16,width-y)},(_,k)=>y+k):[y];
   for(const line of lines){
    const emit=(pos:number,sum:bigint)=>column?put(line,pos,sum):put(pos,line,sum);
    for(let x=0;x<left;x++)emit(x,sample(line,x,x,0));
    for(let x=left;x<right;x++)emit(x,sample(line,x,left,x-left));
    for(let x=right;x<sizew;x++)emit(x,sample(line,x,x,0));
   }
  }
 }
 return out;
};
it('parses gblur options: defaults, positionals, expressions, float32 storage and refusals',()=>{
 expect(parseGblurOptions(null)).toEqual({name:'gblur',sigma:0.5,steps:1,planes:15,sigmaV:-1});expect(Object.isFrozen(parseGblurOptions(''))).toBe(true);
 expect(parseGblurOptions('2:3:5:0.7')).toEqual({name:'gblur',sigma:2,steps:3,planes:5,sigmaV:f(0.7)});
 expect(parseGblurOptions('sigma=max:steps=max:planes=min:sigmaV=min')).toEqual({name:'gblur',sigma:1024,steps:6,planes:0,sigmaV:-1});
 expect(parseGblurOptions('sigmaV=default+1:sigma=1/3:steps=2.5')).toEqual({name:'gblur',sigma:f(1/3),steps:2,planes:15,sigmaV:0});
 for(const [options,message]of [['sigma=-0.1','sigma'],['sigma=1024.5','sigma'],['sigma=abc','sigma'],['steps=0','steps'],['steps=7','steps'],['planes=16','planes'],['sigmaV=-1.5','sigmaV'],['sigmaV=0/0','sigmaV'],['foo=1','Unsupported'],['threads=2','Unsupported'],['enable=1','timeline'],['1:2:3:4:5','']] as const)expect(()=>parseGblurOptions(options),options).toThrow(message);
 expect(gblurPixelFormats).toHaveLength(60);expect(gblurPixelFormats.slice(0,57)).toEqual(convolutionEdgePixelFormats);expect(gblurPixelFormats.slice(57)).toEqual(['gbrpf32le','gbrapf32le','grayf32le']);
 expect([...gblurExecutableFormats].sort()).toEqual(['gbrp','gray','yuv420p','yuv422p','yuv444p','yuva420p']);
 expect(videoOperator('gblur')).toBe(gblurOperator);expect(gblurOperator.formats!(parseGblurOptions(null))).toBe(gblurPixelFormats);expect(gblurOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(gblurOperator.refusesCommands).toBe(true);expect(gblurOperator.timeline).toBeUndefined();
});
it('computes set_params like the binary64 source and its isnormal fallbacks',()=>{
 // sigma 0: lambda 0, dnu 0/0; every parameter falls back (postscale 1, boundaryscale 1, nu 0), so the plane is unchanged.
 expect(gblurParams(0,1)).toEqual({postscale:1,boundaryscale:1,nu:0});expect(gblurParams(0,6)).toEqual({postscale:1,boundaryscale:1,nu:0});
 for(const [sigma,steps]of [[0.5,1],[2,1],[5,3],[1024,6],[0.001,2]] as const){
  const s=f(sigma),lambda=f(s*s)/(2*steps),dnu=(1+2*lambda-Math.sqrt(1+4*lambda))/(2*lambda),params=gblurParams(s,steps);
  expect(params.nu).toBe(f(dnu));expect(params.boundaryscale).toBe(f(1/(1-dnu)));expect(params.postscale).toBe(f((dnu/lambda)**steps));
 }
});
it('runs gblur like the independent restatement on every executable format, size, option set and arithmetic',()=>{
 const options=['','sigma=2:steps=1','sigma=5:sigmaV=1:planes=1','sigma=0','sigma=0.1','sigma=1024:steps=6','sigma=3:steps=6','sigma=0.7:steps=3:planes=6','sigmaV=0:sigma=4','sigma=50:steps=4','planes=0'];
 let compared=0;
 for(const pixelFormat of gblurExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[19,6]] as const)for(const option of options)for(const arithmetic of ['aarch64','x86_64'] as const){
  const step=parseGblurOptions(option),input=frame(pixelFormat,width,height,width*height+option.length),actual=gblurVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect([actual.width,actual.height]).toEqual([width,height]);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} gblur=${option} ${arithmetic}`).toEqual(Buffer.from(naiveGblur(input,step,arithmetic!=='x86_64')));compared++;
 }
 expect(compared).toBe(6*6*11*2);
 // The fused and rounded recursions differ, so the arithmetic choice is observable; sigma 0 is the identity.
 const input=frame('gray',160,90,3);let differ=0;
 for(const option of ['sigma=3:steps=3','sigma=50:steps=6','sigma=0.7','sigma=1024:steps=6','sigma=5:sigmaV=1']){const step=parseGblurOptions(option),a=tight(gblurVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic:'aarch64'})),b=tight(gblurVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic:'x86_64'}));differ+=a.filter((value,i)=>value!==b[i]).length;}
 expect(differ).toBeGreaterThan(0);
 expect(Buffer.from(tight(gblurVideoFrame(input,parseGblurOptions('sigma=0:steps=4'),{maxFrameBytes:1<<20})))).toEqual(Buffer.from(tight({...input,planes:input.planes,linesizes:input.linesizes})));
});
it('parses convolution matrices, rdiv, bias and modes like param_init',()=>{
 // sscanf("%d"): sign and digits, 64-bit saturation then int truncation, nothing converted keeps the zero slot.
 for(const [text,value]of [['abc',null],['1.5',1],['+3',3],['-0',0],['2147483648',-2147483648],['99999999999',1215752191],['-2147483649',2147483647],['0x10',0],['1e3',1],['--1',null],['+',null],['12abc',12],['9223372036854775808',-1],['-99999999999999999999999',0],['4294967297',1],['\t7',7]] as const)expect(scanMatrixInteger(text),text).toBe(value);
 expect(matrixTokens('|1  2||3 |')).toEqual(['1','2','3']);expect(matrixTokens(Array(60).fill('1').join(' '))).toHaveLength(49);expect(matrixTokens('')).toEqual([]);
 const identity=parseConvolutionOptions(null);
 for(const plane of identity.planes)expect(plane).toEqual({matrix:[0,0,0,0,1,0,0,0,0],mode:0,size:3,rdiv:1,bias:0,copy:true,identity:true});
 const sharpen=parseConvolutionOptions('0 -1 0 -1 5 -1 0 -1 0:1 1 1 1 1 1 1 1 1:0 0 0 0 0 0 0 0 0:1 -2 1 -2 4 -2 1 -2 1');
 expect(sharpen.planes.map(plane=>plane.rdiv)).toEqual([1,f(1/9),1,1]);expect(sharpen.planes.map(plane=>plane.copy)).toEqual([false,false,false,false]);
 // The float32 sum: 16777217 + 1 rounds, and 1/sum is a binary64 reciprocal stored as float32.
 expect(convolutionPlane('16777216 1 1 0 0 0 0 0 0',0,0,0,'0m').rdiv).toBe(f(1/f(f(16777216+1)+1)));
 expect(parseConvolutionOptions('0rdiv=0.25:1bias=3:2mode=row:3mode=column').planes.map(plane=>[plane.rdiv,plane.bias,plane.mode,plane.size,plane.copy])).toEqual([[0.25,0,0,3,false],[1,3,0,3,false],[1,0,1,9,false],[1,0,2,9,false]]);
 expect(parseConvolutionOptions('0m=1 2 3:0mode=row:1m=7:1mode=column').planes.slice(0,2).map(plane=>[plane.size,plane.rdiv])).toEqual([[3,f(1/6)],[1,f(1/7)]]);
 expect(parseConvolutionOptions(`0m=${Array(25).fill(1).join(' ')}:1m=${Array(49).fill(0).map((_,i)=>i===24?1:0).join(' ')}`).planes.slice(0,2).map(plane=>[plane.size,plane.rdiv,plane.copy,plane.identity])).toEqual([[5,f(1/25),false,false],[7,1,true,true]]);
 expect(parseConvolutionOptions('0rdiv=1:0bias=0').planes[0]!.copy).toBe(true);expect(parseConvolutionOptions('0bias=0.5').planes[0]).toMatchObject({copy:false,identity:true});
 expect(parseConvolutionOptions('0mode=column:1mode=1.6').planes.slice(0,2).map(plane=>plane.mode)).toEqual([2,2]);expect(()=>parseConvolutionOptions('1mode=2.5')).toThrow('1mode');
 for(const [options,message]of [['0m=1 2','must be odd'],['3m=1 2 3 4','must be odd'],['0m=','must be odd'],['0m=1 2 3 4 5','9, 25 or 49'],[`0m=${Array(11).fill(1).join(' ')}`,'9, 25 or 49'],['0mode=3','0mode'],['1mode=foo','1mode'],['0rdiv=-1','0rdiv'],['0rdiv=3e9','0rdiv'],['2bias=-1','2bias'],['3bias=abc','3bias'],['4m=1','Unsupported'],['threads=1','Unsupported'],['enable=1','timeline']] as const)expect(()=>parseConvolutionOptions(options),options).toThrow(message);
 expect(videoOperator('convolution')).toBe(convolutionOperator);expect(convolutionOperator.formats!(identity)).toBe(convolutionEdgePixelFormats);expect(convolutionOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(convolutionOperator.refusesCommands).toBe(true);
});
it('converts the wrapped sum like scvtf, fmadd, fadd 0.5 and the saturating or x86 conversion',()=>{
 expect(convolutionOutput(10,0.5,0,true)).toBe(5);expect(convolutionOutput(-10,1,0,true)).toBe(0);expect(convolutionOutput(1000,1,0,false)).toBe(255);
 // 2^31 and beyond: arm64 saturates (255 / 0 after the clip), x86 cvttss2si gives INT_MIN (0).
 expect(convolutionOutput(100,100000000,0,true)).toBe(255);expect(convolutionOutput(100,100000000,0,false)).toBe(0);expect(convolutionOutput(-100,100000000,0,true)).toBe(0);
 // sum * rdiv + bias + 0.5: the fused multiply-add keeps the exact product (witnesses: 270*0.06+0.3, 26*0.7+0.3).
 expect([convolutionOutput(270,f(0.06),f(0.3),true),convolutionOutput(270,f(0.06),f(0.3),false)]).toEqual([17,16]);
 expect(convolutionOutput(26,f(0.7),f(0.3),true)).not.toBe(convolutionOutput(26,f(0.7),f(0.3),false));
 for(let sum=-3000;sum<3000;sum++)for(const [rdiv,bias]of [[f(0.06),f(0.3)],[f(0.7),f(0.4)],[f(1/9),0]] as const)expect(convolutionOutput(sum,rdiv,bias,true)).toBe(Math.min(255,Math.max(0,Math.trunc(f(fusedMultiplyAdd(f(sum),rdiv,bias,24)+0.5)))));
});
it('runs convolution like the independent restatement on every executable format, size, matrix and arithmetic',()=>{
 const seven=Array.from({length:49},(_,i)=>String((i*37)%11-5)).join(' ');
 const options=['','0 -1 0 -1 5 -1 0 -1 0:0 -1 0 -1 5 -1 0 -1 0:0 -1 0 -1 5 -1 0 -1 0:0 -1 0 -1 5 -1 0 -1 0',`0m=${'1 4 6 4 1 4 16 24 16 4 6 24 36 24 6 4 16 24 16 4 1 4 6 4 1'}:0rdiv=1/256:2m=${Array(25).fill(1).join(' ')}`,
  `0m=${seven}:0bias=40:1m=${seven}:1rdiv=0.1`,'0m=1 2 3 2 1:0mode=row:1m=1 0 -1:1mode=row:1bias=128:2m=7:2mode=row:2rdiv=0.25','0m=1 2 3 4 5 6 7 8 9 10 11:0mode=column:1m=1|-2|1:1mode=column:1bias=100:3m=-1 0 1:3mode=column:3bias=128',
  '0m=0 0 0 0 100 0 0 0 0:0rdiv=100000000:1m=0 0 0 0 -100 0 0 0 0:1rdiv=100000000','0m=2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647:0rdiv=0.0000001:2m=1 1 1 1 1 1 1 1 1:2rdiv=1/9',
  `0m=${Array(49).fill(1).join(' ')}:0mode=row:1m=${Array(33).fill(2).join(' ')}:1mode=column:1rdiv=0.01`];
 let compared=0;
 for(const pixelFormat of convolutionEdgeExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[40,7],[6,40]] as const)for(const option of options)for(const arithmetic of ['aarch64','x86_64'] as const){
  const step=parseConvolutionOptions(option),input=frame(pixelFormat,width,height,width*height+option.length),actual=convolutionVideoFrame(input,step,{maxFrameBytes:1<<20,arithmetic});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} convolution=${option} ${arithmetic}`).toEqual(Buffer.from(naiveConvolution(input,step,arithmetic!=='x86_64')));compared++;
 }
 expect(compared).toBe(6*7*9*2);
});
it('rejects unsupported layouts, budgets, malformed storage, settings, the NULL-filter identity planes and cancellation explicitly',()=>{
 const gblur=parseGblurOptions(null),convolution=parseConvolutionOptions(null);
 for(const pixelFormat of ['rgb24','rgba','nv12','gbrap','yuv420p10le','gray16le','grayf32le','yuva444p'])for(const run of [()=>gblurVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},gblur,{maxFrameBytes:64}),()=>convolutionVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},convolution,{maxFrameBytes:64})])expect(run,pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',5,3);
 expect(()=>gblurVideoFrame(src,gblur,{maxFrameBytes:20})).toThrow('Gblur frame exceeds allocation limit');expect(()=>gblurVideoFrame(src,gblur,{maxFrameBytes:40})).toThrow('Gblur workspace exceeds allocation limit');expect(()=>gblurVideoFrame(src,gblur,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 expect(()=>convolutionVideoFrame(src,convolution,{maxFrameBytes:20})).toThrow('Convolution frame exceeds allocation limit');expect(()=>convolutionVideoFrame(src,convolution,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 for(const run of [(input:VideoFrameData)=>gblurVideoFrame(input,gblur,{maxFrameBytes:64}),(input:VideoFrameData)=>convolutionVideoFrame(input,convolution,{maxFrameBytes:64})]){
  expect(()=>run({...src,planes:src.planes.slice(1)})).toThrow('plane count');expect(()=>run({...src,linesizes:[1,3,3]})).toThrow('stride or storage');
  expect(()=>run({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}})).toThrow('time base');
  const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>gblurVideoFrame(src,gblur,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');expect(()=>convolutionVideoFrame(src,convolution,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
 }
 for(const bad of [{...gblur,sigma:-1},{...gblur,sigma:0.1},{...gblur,steps:0},{...gblur,steps:1.5},{...gblur,planes:16},{...gblur,sigmaV:-2},{...gblur,name:'avgblur'}])expect(()=>gblurVideoFrame(src,bad as GblurStep,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid gblur settings');
 const plane=convolution.planes[0];
 for(const bad of [{...plane,matrix:[1,2]},{...plane,size:5},{...plane,mode:3},{...plane,rdiv:0},{...plane,rdiv:0.1},{...plane,bias:-1},{...plane,matrix:[0.5,0,0,0,1,0,0,0,0]},{...plane,identity:undefined}])expect(()=>convolutionVideoFrame(src,{name:'convolution',planes:[bad,plane,plane,plane]} as unknown as ConvolutionStep,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid convolution settings');
 // param_init leaves the eight-bit filter NULL for an identity square matrix with rdiv != 1 or bias != 0 (Native SIGSEGV):
 // refused when the format has the plane, ignored when it does not.
 const crash=parseConvolutionOptions('3bias=1');
 expect(()=>convolutionVideoFrame(frame('yuva420p',4,4),crash,{maxFrameBytes:1<<10})).toThrow('3m: an identity 3x3 matrix');expect(tight(convolutionVideoFrame(src,crash,{maxFrameBytes:64}))).toEqual(tight({...src}));
 expect(()=>compileVideoFilterChain('convolution=0bias=1').plan('gray',4,4)).toThrow('identity');expect(()=>compileVideoFilterGraph('[0:v]convolution=1rdiv=2[o]').plan({format:'yuv420p',width:4,height:4},[null])).toThrow('identity');
 expect(compileVideoFilterChain('convolution=1rdiv=2').plan('gray',4,4).stages.map(stage=>stage.operation??'scale')).toEqual(['convolution']);
});
it('plans gblur and convolution on every path, refuses formats without frame storage at plan time and refuses runtime commands',async()=>{
 expect(compileVideoFilterChain('gblur=sigma=2,hflip').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['gblur','gbrp'],['hflip','gbrp']]);
 expect(compileVideoFilterChain('convolution=0 -1 0 -1 5 -1 0 -1 0').plan('yuv420p',3,3).stages.map(stage=>stage.operation??'scale')).toEqual(['convolution']);
 expect(compileVideoFilterGraph('[0:v]gblur=3[o]').plan({format:'gray',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('gray');
 for(const source of ['rgba','bgra','gray16be','rgba64be','ya8'])for(const name of ['gblur','convolution']){
  expect(()=>compileVideoFilterChain(name).plan(source,4,4),`${name} ${source}`).toThrow(/not implemented|not supported/);
  expect(()=>compileVideoFilterGraph(`[0:v]${name}[o]`).plan({format:source,width:4,height:4},[null]),`${name} ${source}`).toThrow(/not implemented|not supported/);
 }
 const source=frame('gray',8,8,3);
 for(const [name,description,commands,naive]of [['gblur','gblur=sigma=3:steps=2',['sigma','steps','planes','sigmaV','enable'],(input:VideoFrameData)=>naiveGblur(input,parseGblurOptions('sigma=3:steps=2'),false)],['convolution','convolution=0m=1 1 1 1 1 1 1 1 1',['0m','0rdiv','0bias','0mode','enable'],(input:VideoFrameData)=>naiveConvolution(input,parseConvolutionOptions('0m=1 1 1 1 1 1 1 1 1'),false)]] as const){
  const actors=createFrameActors(description,{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,arithmetic:'x86_64',numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
  try{for(const command of commands)expect(()=>actors.sendFilterCommand(name,command,'1'),`${name} ${command}`).toThrow(`${name} runtime commands are not implemented`);
   actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
   // The actor passes its arithmetic profile to the kernel.
   expect(Buffer.from(tight(result.event!.frame))).toEqual(Buffer.from(naive(source)));}finally{actors.dispose();}
 }
});
