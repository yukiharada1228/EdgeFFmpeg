// The deterministic source signals tests/fixtures/ape/generate.mjs encodes with the Monkey's Audio encoder, restated
// so the unit tests can check the decoder against the lossless source independently of Native. Keep in step with
// generate.mjs (the same cases, seeds and sample formulas).
export interface ApeSignalCase {readonly channels:number;readonly rate:number;readonly bits:8|16|24;readonly samples:number;readonly signal?:'pseudo'|'silence'|'extreme'|'sparse'}
export const APE_SIGNAL_CASES:readonly (readonly [string,ApeSignalCase,number])[]=[
 ['s16-stereo-c1000.ape',{channels:2,rate:44100,bits:16,samples:12345},1000],
 ['s16-stereo-c2000.ape',{channels:2,rate:44100,bits:16,samples:12345},2000],
 ['s16-stereo-c3000.ape',{channels:2,rate:44100,bits:16,samples:12345},3000],
 ['s16-stereo-c4000.ape',{channels:2,rate:44100,bits:16,samples:12345},4000],
 ['s16-stereo-c5000.ape',{channels:2,rate:44100,bits:16,samples:12345},5000],
 ['s16-mono-c1000.ape',{channels:1,rate:22050,bits:16,samples:9001},1000],
 ['s16-mono-c3000.ape',{channels:1,rate:22050,bits:16,samples:9001},3000],
 ['s16-mono-c5000.ape',{channels:1,rate:48000,bits:16,samples:9001},5000],
 ['u8-stereo-c2000.ape',{channels:2,rate:8000,bits:8,samples:7000},2000],
 ['u8-mono-c4000.ape',{channels:1,rate:11025,bits:8,samples:7000},4000],
 ['s24-stereo-c1000.ape',{channels:2,rate:96000,bits:24,samples:8000},1000],
 ['s24-stereo-c2000.ape',{channels:2,rate:48000,bits:24,samples:8000},2000],
 ['s24-stereo-c4000.ape',{channels:2,rate:48000,bits:24,samples:8000},4000],
 ['s24-stereo-c5000.ape',{channels:2,rate:44100,bits:24,samples:8000},5000],
 ['s24-mono-c3000.ape',{channels:1,rate:44100,bits:24,samples:8000},3000],
 ['s24-extreme-c2000.ape',{channels:2,rate:44100,bits:24,samples:6000,signal:'extreme'},2000],
 ['s24-extreme-c4000.ape',{channels:2,rate:44100,bits:24,samples:6000,signal:'extreme'},4000],
 ['s16-pseudo-c2000.ape',{channels:2,rate:44100,bits:16,samples:6000,signal:'pseudo'},2000],
 ['s16-silence-c2000.ape',{channels:2,rate:44100,bits:16,samples:5000,signal:'silence'},2000],
 ['s16-silence-mono-c3000.ape',{channels:1,rate:44100,bits:16,samples:5000,signal:'silence'},3000],
 ['s16-frames-c2000.ape',{channels:2,rate:44100,bits:16,samples:160000,signal:'sparse'},2000],
 ['s16-frames-mono-c1000.ape',{channels:1,rate:8000,bits:16,samples:150000,signal:'sparse'},1000],
 ['s24-frames-c3000.ape',{channels:2,rate:48000,bits:24,samples:80000,signal:'sparse'},3000],
 ['s16-short-c2000.ape',{channels:2,rate:44100,bits:16,samples:17},2000],
 ['s16-tagged-c2000.ape',{channels:2,rate:44100,bits:16,samples:4000},2000],
];
/** The interleaved integer samples (signed, 8-bit as -128..127) generate.mjs writes for case `index`. */
export function apeSignal(index:number):Int32Array{
 const options=APE_SIGNAL_CASES[index]![1],{channels,bits,samples,signal='mixed'}=options as ApeSignalCase&{signal?:string};
 let state=(index*7919+bits)>>>0||1;
 const noise=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;};
 const full=bits===8?127:bits===16?32767:8388607,out=new Int32Array(samples*channels);
 const value=(n:number,c:number):number=>{
  if(signal==='silence')return 0;
  if(signal==='extreme')return (Math.floor(n/37)%2?1:-1)*(c?-1:1)*(full+(n%3===0?1:0));
  if(signal==='sparse')return n%20000<1500?0.3*full*Math.sin(n*(0.02+0.003*c))+noise()*full*0.01:0;
  const phase=Math.floor(n/3000)%4;
  if(phase===0)return 0.45*full*Math.sin(n*(0.011+0.002*c))+0.2*full*Math.sin(n*0.173);
  if(phase===1)return noise()*full*0.05+0.3*full*Math.sin(n*0.05*(c+1));
  if(phase===2)return n%600<25?noise()*full*0.8:0;
  return 0.9*full*Math.sin(n*0.002*(c+1))*Math.cos(n*0.0007);
 };
 for(let n=0,at=0;n<samples;n++){
  const left=value(n,0);
  for(let c=0;c<channels;c++){const v=signal==='pseudo'?left:value(n,c);out[at++]=Math.max(-full-1,Math.min(full,Math.round(v)));}
 }
 return out;
}
