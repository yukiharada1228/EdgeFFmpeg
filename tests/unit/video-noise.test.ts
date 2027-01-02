import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {NoiseState,noiseExecutableFormats,noiseOperator,noisePixelFormats,noiseStateful,noiseVideoFrame,parseNoiseOptions} from '../../packages/avfilter/src/video-ops/noise.js';
import type {NoiseStep} from '../../packages/avfilter/src/video-ops/noise.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
import {darwinLog} from '../../packages/swresample/src/darwin-libm.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** An independent AVLFG: the state words seeded from RFC 1321 MD5 digests computed with BigInt-free 32-bit arithmetic in a
 * different shape (a closure over a plain array) from the shared class. */
function naiveLfg(seed:number){
 const rotl=(x:number,c:number)=>((x<<c)|(x>>>(32-c)))>>>0,K=Array.from({length:64},(_,i)=>Math.floor(Math.abs(Math.sin(i+1))*2**32)>>>0);
 const R=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
 const md5=(block:number[])=>{
  const words=[0,1,2,3].map(i=>block[i*4]!|(block[i*4+1]!<<8)|(block[i*4+2]!<<16)|(block[i*4+3]!<<24)).concat([0x80,0,0,0,0,0,0,0,0,0,128,0]);
  let [a,b,c,d]=[0x67452301,0xefcdab89,0x98badcfe,0x10325476];const h=[a,b,c,d];
  for(let i=0;i<64;i++){
   const round=i>>4,f=round===0?(b&c)|(~b&d):round===1?(d&b)|(~d&c):round===2?b^c^d:c^(b|~d),g=round===0?i:round===1?(5*i+1)%16:round===2?(3*i+5)%16:(7*i)%16;
   const next=(b+rotl((a+f+K[i]!+words[g]!)>>>0,R[round*4+(i&3)]!))>>>0;a=d;d=c;c=b;b=next;
  }
  return [(h[0]!+a)>>>0,(h[1]!+b)>>>0,(h[2]!+c)>>>0,(h[3]!+d)>>>0];
 };
 const state=new Array<number>(64).fill(0),bytes=new Array<number>(16).fill(0);
 for(let i=8;i<64;i+=4){
  for(let k=0;k<4;k++)bytes[k]=(seed>>>(8*k))&255;bytes[4]=i;
  const digest=md5(bytes);for(let k=0;k<4;k++){state[i+k]=digest[k]!;for(let b=0;b<4;b++)bytes[k*4+b]=(digest[k]!>>>(8*b))&255;}
 }
 let index=0;
 return ()=>{const value=(state[(index+40)%64]!+state[(index+9)%64]!)>>>0;state[index%64]=value;index++;return value;};
}
/** Naive init_noise plus filter_frame for one component across frames: C-order arithmetic, fma(a,b,c) where the reference
 * build fuses, the float clip, and the per-row prev_shift rewrite of averaged noise. */
function naiveComponent(seed:number,strength:number,flags:number,comp:number){
 const next=naiveLfg((seed+comp*31415)>>>0),randN=(range:number)=>Math.floor(range*next()/4294967296),patt=[-1,0,1,0];
 const table:number[]=[];
 if(strength){
  for(let i=0,j=0;i<5120;i++,j++){
   let value:number;
   if(flags&1){
    const r=randN(strength)-Math.trunc(strength/2);
    if(flags&8)value=flags&16?Math.trunc(Math.trunc(r/6)+patt[j%4]!*strength*0.25/3):Math.trunc(r/3);
    else value=flags&16?Math.trunc(fusedMultiplyAdd(patt[j%4]!*strength,0.25,Math.trunc(r/2),53)):r;
   }else{
    let x1:number,x2:number,w:number;
    do{x1=2*next()/4294967296-1;x2=2*next()/4294967296-1;w=fusedMultiplyAdd(x1,x1,x2*x2,53);}while(w>=1);
    w=Math.sqrt(-2*darwinLog(w)/w);let y1=x1*w*(strength/Math.sqrt(3));
    if(flags&16)y1=fusedMultiplyAdd(patt[j%4]!*strength,0.35,y1/2,53);
    y1=Math.min(Math.max(Math.fround(y1),-128),127);if(flags&8)y1/=3;value=Math.trunc(y1);
   }
   table.push(((value%256)+384)%256-128);
   if(randN(6)===0)j--;
  }
 }
 const prev=strength?Array.from({length:4096*3},()=>next()&1023):[],shifts=new Array<number>(4096).fill(0);let initialised=false;
 return (src:(y:number,x:number)=>number,width:number,height:number):number[]=>{
  if(strength&&(!initialised||(flags&2))){for(let i=0;i<4096;i++)shifts[i]=next()&1023;initialised=true;}
  const out:number[]=[];
  for(let y=0;y<height;y++){
   const ix=y%4096;
   for(let x0=0;x0<width;x0+=4096){
    for(let x=x0;x<Math.min(width,x0+4096);x++){
     const s=src(y,x),i=x-x0;
     if(!strength)out.push(s);
     else if(flags&8){const v=s>127?s-256:s,n=table[prev[ix*3]!+i]!+table[prev[ix*3+1]!+i]!+table[prev[ix*3+2]!+i]!;out.push(((v+Math.floor(n*v/128))%256+256)%256);}
     else out.push(Math.min(255,Math.max(0,s+table[shifts[ix]!+i]!)));
    }
    if(strength&&(flags&8))prev[ix*3+shifts[ix]!%3]=shifts[ix]!;
   }
  }
  return out;
 };
}
it('parses noise options: defaults, positionals, aliases, the all_* merge, ignored component seeds, flags and refusals',()=>{
 const none=parseNoiseOptions(null,true);expect(none.components).toEqual([0,1,2,3].map(()=>({seed:123457,strength:0,flags:0})));expect(Object.isFrozen(none)).toBe(true);expect(noiseStateful(none)).toBe(false);
 expect(parseNoiseOptions('5:20:16',true).components.every(c=>c.seed===5&&c.strength===20&&c.flags===16)).toBe(true);
 const mixed=parseNoiseOptions('c0s=30:c0f=u+p:c1_strength=10:c1_seed=99:c2f=t',true);
 expect(mixed.components).toEqual([{seed:123457,strength:30,flags:17},{seed:123457,strength:10,flags:0},{seed:123457,strength:0,flags:2},{seed:123457,strength:0,flags:0}]);
 // A temporal flag on a zero-strength component draws nothing: the configuration stays frame-invariant.
 expect(noiseStateful(mixed)).toBe(false);expect(mixed.scopedRefusal).toBeUndefined();
 expect(parseNoiseOptions('alls=40:c1s=90:allf=a',false).components.map(c=>[c.strength,c.flags])).toEqual([[40,8],[40,8],[40,8],[40,8]]);
 expect(parseNoiseOptions('c0f=u:c0f=+p:c0f=-u:c0s=1',true).components[0]!.flags).toBe(16);
 expect(parseNoiseOptions('all_seed=0',true).components[3]!.seed).toBe(0);
 const temporal=parseNoiseOptions('alls=10:allf=t',true);expect(noiseStateful(temporal)).toBe(true);expect(temporal.scopedRefusal).toMatch(/actor and timed paths only/);expect(parseNoiseOptions('alls=10:allf=t',false).scopedRefusal).toBeUndefined();
 for(const [text,message]of [['alls=101',/Result too large/],['all_seed=-2',/Result too large/],['allf=z',/Invalid argument/],['foo=1',/Option not found/],['alls=10:enable=1',/timeline/],['alls=10:threads=2',/generic option/],['alls=abc',/Invalid argument|numeric/]] as const)expect(()=>parseNoiseOptions(text,true),text).toThrow(message);
});
it('declares the native query_formats list and runs its eight-bit members',()=>{
 expect(noisePixelFormats.slice(0,13)).toEqual(['yuv420p','yuv422p','yuv444p','yuv410p','yuv411p','yuvj420p','yuvj422p','yuvj444p','nv12','nv21','yuv440p','yuvj440p','yuva420p']);expect(noisePixelFormats).toHaveLength(53);
 expect(noiseExecutableFormats).toEqual(['yuv420p','yuv422p','yuv444p','yuvj420p','yuvj422p','yuvj444p','nv12','nv21','yuva420p','gbrp']);
 expect(noiseOperator.formats!(parseNoiseOptions(null,true))).toBe(noisePixelFormats);
});
it('matches an independent restatement of init_noise and filter_frame over several frames on every executable layout',()=>{
 const cases:readonly string[]=['alls=20','alls=100:all_seed=77','c0s=30:c0f=u:c1s=12:c1f=u+p:c2s=40:c2f=p','alls=25:allf=t','alls=30:allf=a','alls=45:allf=a+u+p:all_seed=9','c0s=60:c0f=t+a+p:c3s=20:c3f=u+a','alls=17:allf=u+t'];
 let checked=0;
 for(const pixelFormat of ['yuv420p','yuv422p','yuv444p','nv12','nv21','yuva420p','gbrp'])for(const text of cases){
  const step:NoiseStep=parseNoiseOptions(text,false),state=new NoiseState(step),layout=pixelLayout(pixelFormat,7,5);
  const naive=step.components.map((c,comp)=>naiveComponent(c.seed,c.strength,c.flags,comp));
  for(let n=0;n<3;n++){
   const input=frame(pixelFormat,7,5,n*13+1),output=noiseVideoFrame(input,state,{maxFrameBytes:1<<16});
   expect(output.linesizes).toEqual(layout.planes.map(p=>p.rowBytes));
   // Every component draws its shifts in comp order on every frame, whether or not the layout has that plane.
   const expected=step.components.map((_,p)=>{const plane=layout.planes[p];const rows=naive[p]!((y,x)=>plane?input.planes[p]![y*input.linesizes[p]!+x]!:0,plane?.rowBytes??0,plane?.height??0);return rows;});
   for(const [p]of layout.planes.entries())expect([...output.planes[p]!],`${pixelFormat}/${text}/frame ${n}/plane ${p}`).toEqual(expected[p]);
   checked++;
  }
 }
 expect(checked).toBe(7*cases.length*3);
});
it('splits rows wider than MAX_RES into line_noise calls with the same shift, and rewrites averaged pointers per chunk',()=>{
 for(const text of ['alls=50:allf=u','alls=50:allf=a']){
  const step=parseNoiseOptions(text,false),state=new NoiseState(step),input=frame('yuv444p',4100,2,5),output=noiseVideoFrame(input,state,{maxFrameBytes:1<<16});
  const naive=naiveComponent(step.components[0]!.seed,step.components[0]!.strength,step.components[0]!.flags,0);
  expect([...output.planes[0]!],text).toEqual(naive((y,x)=>input.planes[0]![y*input.linesizes[0]!+x]!,4100,2));
 }
});
it('rejects unsupported layouts, budgets, malformed storage and cancellation explicitly',()=>{
 const state=new NoiseState(parseNoiseOptions('alls=10',false));
 for(const pixelFormat of ['rgb24','gray','rgba','yuv420p10le'])expect(()=>noiseVideoFrame(frame(pixelFormat,4,4),state,{maxFrameBytes:1<<12}),pixelFormat).toThrow(/not implemented|Unsupported video pixel format/);
 const src=frame('yuv420p',4,4);
 expect(()=>noiseVideoFrame(src,state,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>noiseVideoFrame({...src,planes:[]},state,{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>noiseVideoFrame({...src,linesizes:[0,2,2]},state,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>noiseVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},state,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>noiseVideoFrame(src,state,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans noise on every path, refuses stateful configurations on the scoped paths before output, and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('noise=alls=20,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['noise','hflip']);
 expect(compileVideoFilterChain('noise').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','gbrp'],['noise','gbrp']]);
 expect(()=>compileVideoFilterChain('noise=alls=20:allf=t').plan('yuv420p',8,8)).toThrow(/actor and timed paths only/);
 expect(()=>compileVideoFilterGraph('[0:v]noise=c0s=5:c0f=a[o]').plan({format:'yuv420p',width:8,height:8},[null])).toThrow(/actor and timed paths only/);
 expect(compileVideoFilterGraph('[0:v]noise=alls=5[o]').plan({format:'yuv444p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv444p');
 const actors=createFrameActors('noise=alls=20:allf=t',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['alls','5'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('noise',command,argument),command).toThrow('noise runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame('yuv420p',8,8)});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.pixelFormat).toBe('yuv420p');}finally{actors.dispose();}
});
