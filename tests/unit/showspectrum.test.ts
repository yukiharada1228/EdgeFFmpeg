import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {configureShowSpectrum,createShowSpectrum,createShowSpectrumPicture,showSpectrumResidentBytes,darwinAtan2f,darwinCos,darwinCosf,darwinExp2f,darwinExpf,darwinHypotf,darwinLog10,darwinLog10f,darwinLog2f,darwinPowf,darwinSincosf,darwinSinf,generateShowSpectrumWindow,parseShowSpectrum,VideoSourceError} from '@edge-ffmpeg/avfilter';
import type {ShowSpectrumConfiguration,ShowSpectrumName,ShowSpectrumPixelFormat} from '@edge-ffmpeg/avfilter';
import {fmaf,fusedMultiplyAdd,NeonSplitRadix,splitRadixMap} from '@edge-ffmpeg/swresample';
import {ATAN2F_CONSTANTS,EXP2_TABLE,SINF_CONSTANTS} from '../../packages/avfilter/src/showspectrum-libm-tables.js';

const fixture=JSON.parse(readFileSync('tests/fixtures/darwin-libm/showspectrum.json','utf8')) as {values:Record<string,string[][]>;windows:[number,number,string,string][]};
const view=new DataView(new ArrayBuffer(8));
const f32=(hex:string)=>{view.setUint32(0,parseInt(hex,16));return view.getFloat32(0);};
const bits32=(x:number)=>{if(Number.isNaN(x))return '7fc00000';view.setFloat32(0,x);return view.getUint32(0).toString(16).padStart(8,'0');};
const f64=(hex:string)=>{view.setBigUint64(0,BigInt('0x'+hex));return view.getFloat64(0);};
const bits64=(x:number)=>{view.setFloat64(0,x);return view.getBigUint64(0).toString(16).padStart(16,'0');};
const fr=Math.fround;
const limits={maxFrameBytes:1<<26,maxResidentBytes:1<<28};

describe('host libm reproductions',()=>{
 const unary:Record<string,(x:number)=>number>={expf:darwinExpf,exp2f:darwinExp2f,log10f:darwinLog10f,log2f:darwinLog2f,pow02:x=>darwinPowf(x,fr(0.2)),sinf:darwinSinf,cosf:darwinCosf,sincosf_sin:x=>darwinSincosf(x)[0],sincosf_cos:x=>darwinSincosf(x)[1]};
 const naive:Record<string,(x:number)=>number>={expf:Math.exp,exp2f:x=>2**x,log10f:Math.log10,log2f:Math.log2,pow02:x=>x**fr(0.2),sinf:Math.sin,cosf:Math.cos,sincosf_sin:Math.sin,sincosf_cos:Math.cos};
 it('match every recorded float result of libsystem_m, most of them where the rounded binary64 function differs',()=>{
  let checked=0,naiveDiffers=0;
  for(const [name,port]of Object.entries(unary)){
   const entries=fixture.values[name]!;expect(entries.length,name).toBeGreaterThanOrEqual(200);
   for(const [argument,result]of entries){
    const x=f32(argument!);expect(bits32(port(x)),`${name}(${argument})`).toBe(result);checked++;
    if(bits32(fr(naive[name]!(x)))!==result)naiveDiffers++;
   }
  }
  for(const [y,x,result]of fixture.values.atan2f!){expect(bits32(darwinAtan2f(f32(y!),f32(x!))),`atan2f(${y}, ${x})`).toBe(result);checked++;}
  for(const [y,x,result]of fixture.values.hypotf!){expect(bits32(darwinHypotf(f32(y!),f32(x!))),`hypotf(${y}, ${x})`).toBe(result);checked++;}
  for(const [argument,result]of fixture.values.cos!){expect(bits64(darwinCos(f64(argument!))),`cos(${argument})`).toBe(result);checked++;}
  expect(checked).toBe(5672);expect(naiveDiffers).toBeGreaterThan(1500);
 });
 it('keep the special paths: saturation, zero, subnormal arguments, the exact atan2f diagonals and signed zeros',()=>{
  expect(darwinExpf(200)).toBe(Infinity);expect(darwinExpf(-200)).toBe(0);expect(darwinExp2f(300)).toBe(Infinity);expect(darwinExp2f(-300)).toBe(0);
  expect(darwinLog10f(0)).toBe(-Infinity);expect(Number.isNaN(darwinLog10f(-1))).toBe(true);expect(darwinLog2f(Infinity)).toBe(Infinity);
  expect(darwinLog10f(f32('00000001'))).toBe(fr(Math.log10(2**-149)));expect(darwinPowf(0,fr(0.2))).toBe(0);expect(darwinPowf(1,fr(0.2))).toBe(1);
  expect(()=>darwinPowf(-1,fr(0.2))).toThrow(RangeError);expect(()=>darwinPowf(0.5,1)).toThrow(RangeError);
  expect(darwinAtan2f(3,3)).toBe(fr(Math.PI/4));expect(darwinAtan2f(-3,-3)).toBe(fr(-3*Math.PI/4));expect(darwinAtan2f(0,0)).toBe(0);expect(Object.is(darwinAtan2f(-0,0),-0)).toBe(true);
  expect(darwinAtan2f(0,-0)).toBe(f32('40490fda'));expect(darwinAtan2f(-0,-0)).toBe(f32('c0490fda'));expect(darwinAtan2f(1e-9,-1)).toBe(f32('40490fda'));
  expect(darwinHypotf(Infinity,Number.NaN)).toBe(Infinity);
  expect(darwinSinf(1e-5)).toBe(fr(1e-5));expect(darwinCosf(1e-5)).toBe(1);expect(darwinSincosf(1e-5)).toEqual([fr(1e-5),1]);
  expect(Number.isNaN(darwinSinf(Infinity))).toBe(true);expect(()=>darwinCos(1e7)).toThrow(RangeError);
 });
});

describe('libsystem_m tables',()=>{
 it('hold the correctly rounded 2^(j/128) in T[j] + (j << 45) and pi fractions in the atan2f and sinf constants',()=>{
  for(let j=0;j<128;j++){
   // m / 2^52 is the nearest double to 2^(j/128) in [1, 2): (2m - 1)^128 <= 2^(j + 53*128) <= (2m + 1)^128.
   const m=(BigInt('0x'+EXP2_TABLE[j]!)+(BigInt(j)<<45n))&((1n<<52n)-1n)|(1n<<52n),target=1n<<BigInt(j+53*128);
   expect((2n*m-1n)**128n<=target&&target<=(2n*m+1n)**128n,`T[${j}]`).toBe(true);
  }
  expect(EXP2_TABLE.length).toBe(128);
  expect(f64(ATAN2F_CONSTANTS[1]!)).toBe(Math.PI);expect(f64(ATAN2F_CONSTANTS[3]!)).toBe(Math.PI/2);expect(f64(ATAN2F_CONSTANTS[8]!)).toBe(Math.PI/4);
  expect(f64(SINF_CONSTANTS[4]!)).toBe(2/Math.PI);expect(f64(SINF_CONSTANTS[5]!)).toBe(Math.PI/2);
 });
});

describe('window_func.h tables',()=>{
 it('match the pinned header compiled with the reference flags for every ported window and FFT length',()=>{
  for(const [kind,size,hash,overlap]of fixture.windows){
   const lut=new Float32Array(size),got=generateShowSpectrumWindow(lut,kind);
   let h=2166136261;for(const value of lut)h=Math.imul(h^parseInt(bits32(value),16),16777619)>>>0;
   expect(h.toString(16).padStart(8,'0'),`${kind}/${size}`).toBe(hash);expect(bits32(got)).toBe(overlap);
  }
  expect(fixture.windows.length).toBe(72);
  expect(()=>generateShowSpectrumWindow(new Float32Array(64),20)).toThrow(/kaiser/);
 });
});

describe('the split-radix FFT that av_tx_init selects',()=>{
 it('is a forward (e^-i) DFT whose inverse map gives the conjugate transform',()=>{
  const n=256,input=new Float32Array(2*n);let seed=7;
  for(let i=0;i<2*n;i++){seed=(Math.imul(seed,1103515245)+12345)>>>0;input[i]=fr((seed>>>8)/(1<<24)-0.5);}
  const out=new Float32Array(2*n),back=new Float32Array(2*n);
  new NeonSplitRadix(n,splitRadixMap(n,0)).run(out,input);
  for(let k=0;k<n;k+=17){
   let re=0,im=0;for(let t=0;t<n;t++){const a=-2*Math.PI*k*t/n;re+=input[2*t]!*Math.cos(a)-input[2*t+1]!*Math.sin(a);im+=input[2*t]!*Math.sin(a)+input[2*t+1]!*Math.cos(a);}
   expect(Math.abs(out[2*k]!-re)+Math.abs(out[2*k+1]!-im)).toBeLessThan(1e-4);
  }
  new NeonSplitRadix(n,splitRadixMap(n,1)).run(back,out);
  for(let i=0;i<2*n;i++)expect(Math.abs(back[i]!/n-input[i]!)).toBeLessThan(1e-5);
 });
});

describe('options',()=>{
 it('parses defaults, shorthand positions, unit constants, expressions and float options like opt.c',()=>{
  const d=parseShowSpectrum('showspectrum',null);
  expect([d.width,d.height,d.slide,d.mode,d.color,d.scale,d.fscale,d.winFunc,d.orientation,d.data,d.start,d.stop,d.fps,d.legend]).toEqual([640,512,0,0,0,1,0,1,0,0,0,0,'auto',false]);
  expect([d.saturation,d.overlap,d.gain,d.rotation,d.drange,d.limit,d.opacity]).toEqual([1,0,1,0,120,0,1]);
  const p=parseShowSpectrum('showspectrumpic',null);
  expect([p.width,p.height,p.color,p.scale,p.legend,p.slide,p.overlap,p.fps]).toEqual([4096,2048,1,3,true,0,0,'auto']);
  const s=parseShowSpectrum('showspectrum','64x32:scroll:separate:moreland:4thrt:log:saturation=2*1.5:win_func=hanning:orientation=horizontal:overlap=0.3:color=rainbow+1:rotation=-0.25:fps=ntsc');
  expect([s.width,s.height,s.slide,s.mode,s.color,s.scale,s.fscale,s.saturation,s.winFunc,s.orientation,s.overlap,s.rotation,s.fps]).toEqual([64,32,1,1,3,4,1,3,1,1,fr(0.3),-0.25,'ntsc']);
  expect(parseShowSpectrum('showspectrum','win_func=welch:data=phase:gain=max:opacity=min').winFunc).toBe(5);
  expect(parseShowSpectrum('showspectrum','gain=max').gain).toBe(128);
 });
 it('fails with Native statuses and refuses size=none',()=>{
  const status=(name:ShowSpectrumName,args:string)=>{try{parseShowSpectrum(name,args);return 0;}catch(error){if(!(error instanceof VideoSourceError))throw error;return error.status;}};
  expect(status('showspectrum','color=15')).toBe(222);expect(status('showspectrum','saturation=10.5')).toBe(222);expect(status('showspectrum','drange=5')).toBe(222);
  expect(status('showspectrum','slide=spiral')).toBe(234);expect(status('showspectrum','legend=maybe')).toBe(234);expect(status('showspectrum','s=12')).toBe(234);
  expect(status('showspectrum','foo=1')).toBe(8);expect(status('showspectrumpic','slide=scroll')).toBe(8);expect(status('showspectrumpic','fps=25')).toBe(8);expect(status('showspectrumpic','data=phase')).toBe(8);
  expect(status('showspectrum','enable=1')).toBe(176);expect(status('showspectrum','s=none')).toBe(null);expect(status('showspectrum','threads=2')).toBe(null);
 });
});

describe('config_output',()=>{
 const configure=(description:string,channels=1,sampleRate=44100,format:ShowSpectrumPixelFormat='yuv444p')=>{const at=description.indexOf('=');return configureShowSpectrum(parseShowSpectrum((at<0?description:description.slice(0,at)) as ShowSpectrumName,at<0?null:description.slice(at+1)),{channels,sampleRate,layoutName:channels===1?'mono':'stereo'},format);};
 it('derives the window, hop, frame rate, legend margins and dB limits as Native does',()=>{
  const c=configure('showspectrum=s=64x128');
  expect([c.winSize,c.hopSize,c.frameRate,c.width,c.height,c.startX,c.planes]).toEqual([256,256,{num:11025n,den:64n},64,128,0,3]);
  expect(configure('showspectrum=s=64x128:overlap=0.5').hopSize).toBe(128);
  expect(configure('showspectrum=s=64x128:overlap=1:win_func=blackman').hopSize).toBe(Math.trunc(fr(fr(1-fr(0.661))*256)));
  expect(configure('showspectrum=s=64x128:slide=fullframe').frameRate).toEqual({num:11025n,den:4096n});
  expect(configure('showspectrum=s=128x64:slide=fullframe:orientation=horizontal').frameRate).toEqual({num:11025n,den:4096n});
  expect(configure('showspectrum=s=64x128:fps=30000/1001').timeBase).toEqual({num:1001n,den:30000n});
  expect(configure('showspectrumpic=s=64x128').frameRate).toEqual({num:1n,den:1n});
  for(const rate of [8000,22050,44100,48000,96000,192000]){const l=configure('showspectrum=s=64x64:legend=1',1,rate);expect(l.startX).toBe(Math.trunc((darwinLog10(rate)+1)*25));expect([l.width,l.height]).toEqual([64+2*l.startX,64+128]);}
  expect(configure('showspectrum=s=64x128:mode=separate',2).channelHeight).toBe(64);
  expect(configure('showspectrum=s=128x64:mode=separate:orientation=horizontal',2).channelWidth).toBe(64);
  const db=configure('showspectrum=s=64x64:limit=-10:drange=50');
  expect(db.dmax).toBe(darwinExpf(fr(fr(-10)*Math.LN10/20)));expect(db.dmin).toBe(darwinExpf(fr(fr(-60)*Math.LN10/20)));
  expect(configure('showspectrum=s=64x64',1,44100,'yuva444p').planes).toBe(4);
  expect(configure('showspectrum=s=64x64:stop=30000',1,44100).stop).toBe(22050);
 });
 it('keeps Native EINVAL failures and refuses the unported forms',()=>{
  const failure=(description:string,channels=1)=>{try{configure(description,channels);return 'ok';}catch(error){if(!(error instanceof VideoSourceError))throw error;return error.status===null?error.message:error.status;}};
  expect(failure('showspectrum=s=64x64:start=100')).toBe(234);expect(failure('showspectrum=s=64x64:start=100:stop=50')).toBe(234);
  expect(failure('showspectrum=s=64x64:overlap=0.9999')).toBe(234);expect(failure('showspectrum=s=64x64:fps=abc')).toBe(234);expect(failure('showspectrum=s=64x64:fps=0')).toBe(234);
  expect(failure('showspectrum=s=64x100')).toMatch(/power of two/);expect(failure('showspectrum=s=64x16')).toMatch(/power of two/);
  expect(failure('showspectrum=s=64x128:mode=separate',3)).toMatch(/power of two/);
  expect(failure('showspectrum=s=64x64:data=uphase')).toMatch(/uphase/);expect(failure('showspectrum=s=64x64:win_func=gauss')).toMatch(/win_func gauss/);
  expect(failure('showspectrum=s=64x65536:stop=1000')).toMatch(/zoom transforms/);
  expect(()=>configureShowSpectrum(parseShowSpectrum('showspectrum','s=64x64'),{channels:65,sampleRate:44100,layoutName:''},'yuv444p')).toThrow(/channels/);
  expect(()=>configureShowSpectrum(parseShowSpectrum('showspectrum','s=64x64'),{channels:1,sampleRate:44100,layoutName:'mono'},'rgb24' as ShowSpectrumPixelFormat)).toThrow(/query_formats/);
 });
});

// ---------------------------------------------------------------------------------------------------------------------
// An independent, deliberately naive restatement of the showspectrum drawing: every column is computed into its own
// [Y, U, V] array from the magnitudes (restated get_scale, color_range and pick_color for the channel and intensity schemes),
// kept in a history of columns, and each emitted picture is rebuilt from that history by slide mode (replace/lreplace write at
// the column position, scroll/rscroll place the newest columns at one edge, fullframe fills from the left), instead of the
// port's in-place memmove. The transform, window and libm calls are the shared primitives.
// ---------------------------------------------------------------------------------------------------------------------
const INTENSITY=[[0,0,0,0],[0.13,.03587126228984074,.1573300977624594,-.02548747583751842],[0.30,.18572281794568020,.1772436246393981,.17475554840414750],[0.60,.28184980583656130,-.1593064119945782,.47132074554608920],[0.73,.65830621175547810,-.3716070802232764,.24352759331252930],[0.78,.76318535758242900,-.4307467689263783,.16866496622310430],[0.91,.95336363636363640,-.2045454545454546,.03313636363636363],[1,1,0,0]].map(row=>row.map(fr));
const rint=(v:number)=>{const c=v>0?Math.min(v,255):0,lo=Math.floor(c),r=c-lo;return r>0.5||r===0.5&&lo%2===1?lo+1:lo;};
function naiveSpectrum(c:ShowSpectrumConfiguration,planes:Float32Array[]):{pts:bigint;data:Uint8Array}[] {
 const d=c.definition,w=d.width,h=d.height,n=c.channels,win=c.winSize,hop=c.hopSize,length=planes[0]!.length;
 const fft=new NeonSplitRadix(win,splitRadixMap(win,0)),frames:{pts:bigint;data:Uint8Array}[]=[],columns:Uint8Array[][]=[];
 const buffers=Array.from({length:n},()=>new Float32Array(win));
 const factor=fr(c.winScale*(d.scale===3?c.winScale:1)*d.gain);
 const range=(ch:number)=>{
  // color_range for the combined channel and intensity schemes.
  const yf=fr(256/n);let uf=d.color===0?fr(yf*Math.PI):yf,vf=uf;
  if(d.color===0){
   const arg=n>1?fr(fusedMultiplyAdd(d.rotation,Math.PI,2*Math.PI*ch/n,53)):0;
   if(n>1){uf=fr(uf*fr(darwinSinf(arg)*0.5));vf=fr(vf*fr(darwinCosf(arg)*0.5));}
   else{uf=fr(uf*fr(darwinSinf(fr(d.rotation*Math.PI))*0.5));vf=fr(vf*fr(darwinCosf(fr(fusedMultiplyAdd(d.rotation,Math.PI,Math.PI/2,53)))*0.5));}
  }else{uf=fmaf(uf,darwinSinf(fr(d.rotation*Math.PI)),uf);vf=fmaf(vf,darwinCosf(fr(fusedMultiplyAdd(d.rotation,Math.PI,Math.PI/2,53))),vf);}
  return [yf,fr(uf*d.saturation),fr(vf*d.saturation)] as const;
 };
 let xpos=d.slide===4?w-1:0,consumed=0,inPts=0,oldPts:bigint|null=null,pts=0n;
 while(consumed<length){
  const count=Math.min(hop,length-consumed),column=[new Float32Array(h),new Float32Array(h).fill(127.5),new Float32Array(h).fill(127.5)];
  for(let ch=0;ch<n;ch++){
   const frame=buffers[ch]!;
   for(let i=0;i<win-hop;i++)frame[i]=frame[i+hop]!;
   for(let i=0;i<hop;i++)frame[win-hop+i]=i<count?planes[ch]![consumed+i]!:0;
   const input=new Float32Array(2*win),out=new Float32Array(2*win);
   for(let i=0;i<win;i++)input[2*i]=fr(frame[i]!*c.windowLut[i]!);
   fft.run(out,input);
   const [yf,uf,vf]=range(ch);
   for(let y=0;y<h;y++){
    let a=fr(darwinHypotf(out[2*y]!,out[2*y+1]!)*factor);
    a=Math.min(Math.max(a,c.dmin),c.dmax);
    if(d.scale===3)a=fr(fmaf(darwinLog10f(a),20,fr(d.drange-d.limit))/d.drange);
    else{a=fr(fr(a-c.dmin)/fr(c.dmax-c.dmin));if(d.scale===1)a=fr(Math.sqrt(a));}
    a=Math.min(Math.max(a,0),1);
    let Y=a,U=a,V=a;
    if(d.color===1){
     let i=1;while(i<7&&INTENSITY[i]![0]!<a)i++;
     const lo=INTENSITY[i-1]!,hi=INTENSITY[i]!;
     if(a<=lo[0]!)[Y,U,V]=[lo[1]!,lo[2]!,lo[3]!];
     else if(a>=hi[0]!)[Y,U,V]=[hi[1]!,hi[2]!,hi[3]!];
     else{const t=fr(fr(a-lo[0]!)/fr(hi[0]!-lo[0]!));[Y,U,V]=[1,2,3].map(k=>fmaf(lo[k]!,fr(1-t),fr(hi[k]!*t))) as [number,number,number];}
    }
    column[0]![y]=fr(column[0]![y]!+fr(yf*Y));column[1]![y]=fr(column[1]![y]!+fr(uf*U));column[2]![y]=fr(column[2]![y]!+fr(vf*V));
   }
  }
  const bytes=column.map(plane=>Uint8Array.from(plane,rint));
  const start=d.slide!==2||xpos===0;
  if(start)inPts=consumed;
  columns.push([...bytes,Uint8Array.of(xpos)]);
  consumed+=count;
  if(start){const num=BigInt(inPts)*c.frameRate.num,den=BigInt(c.sampleRate)*c.frameRate.den;pts=(2n*num+den)/(2n*den);}
  xpos=d.slide===4?(xpos===0?w-1:xpos-1):(xpos+1)%w;
  if((d.slide!==2||xpos===0)&&(oldPts===null||oldPts<pts||d.slide===2)){
   oldPts=pts;
   // Rebuild the picture from the column history.
   const picture=[new Uint8Array(w*h),new Uint8Array(w*h).fill(128),new Uint8Array(w*h).fill(128)];
   const place=(col:Uint8Array[],x:number)=>{for(let p=0;p<3;p++)for(let y=0;y<h;y++)picture[p]![(h-1-y)*w+x]=col[p]![y]!;};
   if(d.slide===1)columns.slice(-w).forEach((col,i,all)=>place(col,w-all.length+i));
   else if(d.slide===3)columns.slice(-w).forEach((col,i,all)=>place(col,all.length-1-i));
   else for(const col of columns)place(col,col[3]![0]!);
   const data=new Uint8Array(3*w*h);picture.forEach((plane,p)=>data.set(plane,p*w*h));
   frames.push({pts,data});
  }
 }
 return frames;
}
describe('naive restatement',()=>{
 function signal(length:number,channels:number,salt:number){
  let seed=salt*7919+1;
  return Array.from({length:channels},(_,ch)=>Float32Array.from({length},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return fr(0.6*Math.sin(2*Math.PI*(300+700*ch)*i/44100)+((seed>>>9)/(1<<23)-1)*0.05*(i%5000<2500?1:0));}));
 }
 it('agrees with the port frame for frame over slide modes, scales, colours, overlaps and chunkings',()=>{
  let frames=0;
  for(const description of ['s=32x64','s=32x64:slide=scroll','s=32x64:slide=rscroll','s=16x64:slide=lreplace:color=intensity','s=16x64:slide=fullframe:scale=log','s=32x64:overlap=0.75:scale=lin:color=intensity','s=32x128:win_func=hamming:rotation=0.6:saturation=-1.5','s=32x64:fps=7:gain=9'])for(const channels of [1,2])for(const chunk of [100,1024]){
   const configuration=configureShowSpectrum(parseShowSpectrum('showspectrum',description),{channels,sampleRate:44100,layoutName:''},'yuv444p');
   const planes=signal(9001,channels,channels+chunk),stream=createShowSpectrum(configuration,limits),actual=[];
   for(let at=0;at<9001;at+=chunk)actual.push(...stream.push(planes.map(plane=>plane.subarray(at,at+chunk))));
   actual.push(...stream.finish());
   const expected=naiveSpectrum(configuration,planes);
   // A fullframe run also sends its partial last picture (cleared from xpos) at EOF, which the restatement does not model.
   const compared=description.includes('fullframe')?expected.length:actual.length;
   expect(actual.length,description).toBe(description.includes('fullframe')?expected.length+1:expected.length);
   expect(actual.slice(0,compared).map(frame=>frame.pts),description).toEqual(expected.map(frame=>frame.pts));
   for(let i=0;i<compared;i++)expect(Buffer.from(actual[i]!.data).equals(Buffer.from(expected[i]!.data)),`${description}/${channels}/${chunk}/${i}`).toBe(true);
   frames+=compared;
  }
  expect(frames).toBeGreaterThan(1500);
 });
});

describe('budgets and misuse',()=>{
 const config=(name:ShowSpectrumName,args:string)=>configureShowSpectrum(parseShowSpectrum(name,args),{channels:2,sampleRate:44100,layoutName:'stereo'},'yuv444p');
 it('refuses budgets, malformed input, reuse, cancellation and out-of-picture legends explicitly',()=>{
  const stream=config('showspectrum','s=32x64');
  expect(()=>createShowSpectrum(stream,{maxFrameBytes:100,maxResidentBytes:1<<28})).toThrow(/frame budget/);
  expect(()=>createShowSpectrum(stream,{maxFrameBytes:1<<26,maxResidentBytes:1000})).toThrow(/resident budget/);
  expect(()=>createShowSpectrumPicture(stream,limits)).toThrow(/showspectrumpic configuration/);
  expect(()=>createShowSpectrum(config('showspectrumpic','s=32x64'),limits)).toThrow(/showspectrum configuration/);
  const live=createShowSpectrum(stream,limits);
  expect(()=>live.push([new Float32Array(4)])).toThrow(/fltp/);
  expect(()=>live.push([new Float32Array(4),new Float32Array(5)])).toThrow(/fltp/);
  expect(live.push([new Float32Array(0),new Float32Array(0)])).toEqual([]);
  live.finish();expect(()=>live.push([new Float32Array(4),new Float32Array(4)])).toThrow(/already ended/);expect(live.finish()).toEqual([]);
  const pictureConfig=config('showspectrumpic','s=32x64'),picture=createShowSpectrumPicture(pictureConfig,{maxFrameBytes:1<<26,maxResidentBytes:showSpectrumResidentBytes(pictureConfig)+100000});
  expect(()=>{for(let i=0;i<64;i++)picture.push([new Float32Array(4096),new Float32Array(4096)]);}).toThrow(/keeps every frame/);
  const empty=createShowSpectrumPicture(config('showspectrumpic','s=32x64'),limits);expect(empty.finish()).toBe(null);expect(()=>empty.finish()).toThrow(/already finished/);
  const controller=new AbortController();controller.abort();
  const aborted=createShowSpectrum(stream,{...limits,signal:controller.signal});
  expect(()=>aborted.push([new Float32Array(4096),new Float32Array(4096)])).toThrow();
  // The legend of a 32x32 yuva444p picture writes alpha rows below the picture (Native writes outside it).
  expect(()=>createShowSpectrum(configureShowSpectrum(parseShowSpectrum('showspectrum','s=32x32:legend=1'),{channels:1,sampleRate:44100,layoutName:'mono'},'yuva444p'),limits)).toThrow(/leaves the/);
 });
});
