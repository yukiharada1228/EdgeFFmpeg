import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {native} from './normalizer-fixtures.js';
export type RestorationKind='clicks'|'clipped'|'noisy';
export type RestorationRaw='s16le'|'f32le'|'f64le';
/** Damaged test signals for adeclick, adeclip and anlmdn: two tones under a slow envelope plus, by kind, sparse impulses and short
 * impulse bursts, hard clipping at +-0.82 (stereo: +-0.7 on channel 1), or uniform noise. A 32-bit LCG keeps every fixture reproducible. */
export function restorationSignal(count:number,channels:number,raw:RestorationRaw,kind:RestorationKind):Uint8Array {
  const width=raw==='s16le'?2:raw==='f32le'?4:8,data=new Uint8Array(count*channels*width),view=new DataView(data.buffer);
  let seed=0x2545f491;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  for(let i=0;i<count;i++)for(let c=0;c<channels;c++){
    const envelope=0.35+0.3*Math.sin(i/9000+c);
    let value=envelope*(0.7*Math.sin(i*(0.031+c*0.011))+0.3*Math.sin(i*0.17+c*2));
    if(kind==='clicks'){
      const r=random();
      if(r<0.0015)value+=(random()<0.5?-1:1)*(0.3+0.6*random());
      else if(r<0.0018)value+=0.5*Math.sin(i*2.9);
      if(Math.floor(i/4000)%7===3&&i%4000<6)value=(i%2===0?0.95:-0.9);
    }else if(kind==='clipped'){
      const limit=c===1?0.7:0.82;value*=2.2;value=Math.max(-limit,Math.min(limit,value));
    }else value=value*0.6+(random()-0.5)*0.2;
    value=Math.max(-1,Math.min(1,value));
    const at=(i*channels+c)*width;
    if(raw==='s16le')view.setInt16(at,Math.round(value*32767),true);else if(raw==='f32le')view.setFloat32(at,value,true);else view.setFloat64(at,value,true);
  }
  return data;
}
/** Writes input.raw and a WAV copy made by the reference binary. */
export function writeRestorationFixture(root:string,raw:RestorationRaw,rate:number,channels:number,count:number,kind:RestorationKind,name='input'):{readonly raw:readonly string[];readonly rawName:string;readonly wav:string} {
  writeFileSync(join(root,`${name}.raw`),restorationSignal(count,channels,raw,kind));
  const declared=['-f',raw,'-ar',String(rate),'-ac',String(channels)];
  execFileSync(native,['-v','error','-y',...declared,'-i',join(root,`${name}.raw`),'-c:a','copy',join(root,`${name}.wav`)]);
  return {raw:declared,rawName:`${name}.raw`,wav:`${name}.wav`};
}
