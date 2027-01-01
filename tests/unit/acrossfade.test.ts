import {describe,expect,it} from 'vitest';
import {compileAudioFilterComplex,parseAudioGraphFilter,AudioGraphError,AudioGraphOptionError} from '@edge-ffmpeg/avfilter';
import {afadeGain} from '../../packages/avfilter/src/audio/afade.js';
import type {AudioGraphFrame,AudioGraphSampleFormat,AudioGraphLayout} from '@edge-ffmpeg/avfilter';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
// acrossfade (packages/avfilter/src/audio-graph/acrossfade.ts) against an independent restatement of af_afade.c: the output of two or more
// clips is every sample of each clip outside its fades, joined by a crossfade (or a fade-out then a fade-in), with the reference's
// single-rounding d = s0*gain0 + s1*gain1 and the fused ipar curve computed through the exact BigInt multiply-add.
const mono:AudioGraphLayout={channels:1,mask:4n},stereo:AudioGraphLayout={channels:2,mask:3n};
const limits={maxFrameBytes:1<<22,maxResidentBytes:1<<26,maxSteps:1<<22};
function random(seed:number){let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};}
const curves=['nofade','tri','ipar','qua','cub','squ','par','desi','quat'] as const;
type Curve=typeof curves[number];
/** fade_gain(curve, index, range, 0, 1), restated from af_afade.c with the arm64 contraction of ipar (fmsub) as one exact rounding. */
function naiveGain(curve:Curve,index:number,range:number):number{
  let g=Math.min(1,Math.max(0,index/range));
  switch(curve){
    case 'nofade':return 1;
    case 'tri':return g;
    case 'ipar':return fusedMultiplyAdd(-(1-g),1-g,1,53);
    case 'qua':return g*g;
    case 'cub':return g*g*g;
    case 'squ':return Math.sqrt(g);
    case 'par':return 1-Math.sqrt(1-g);
    case 'desi':g=g<=0.5?(2*g)*(2*g)*(2*g)/2:1-(2*(1-g))*(2*(1-g))*(2*(1-g))/2;return g;
    case 'quat':return g*g*g*g;
  }
}
type Clip=number[][];// [channel][sample]
const formats:Readonly<Record<string,{width:number;store:(v:number)=>number}>>={
  s16:{width:2,store:v=>((Math.trunc(v)%65536)+98304)%65536-32768},
  s32:{width:4,store:v=>{const t=Math.trunc(v);if(t>2147483647||t< -2147483648)throw new Error('overflow');return t===0?0:t;}},
  flt:{width:4,store:v=>Math.fround(v)},
  dbl:{width:8,store:v=>v}
};
/** The sample stream acrossfade emits for a list of clips (in the working format, packed or planar alike). */
function naive(clips:readonly Clip[],n:number,overlap:boolean,c1:Curve,c2:Curve,format:string):Clip{
  const store=formats[format.replace(/p$/,'')]!.store,channels=clips[0]!.length;
  const out:Clip=Array.from({length:channels},()=>[]);
  let rest=clips[0]!.map(channel=>[...channel]);
  for(let k=1;k<clips.length;k++){
    const next=clips[k]!,last=k===clips.length-1;
    // The first clip keeps all but its last n samples; the next one lends its head (at most half of it when it is sandwiched).
    const lenA=rest[0]!.length,tailA=Math.min(lenA,n);
    // A sandwiched clip that reaches EOF with fewer than 2n samples reserves its second half for the next fade-out.
    const lenB=next[0]!.length,headB=Math.min(last||lenB>=2*n?lenB:Math.trunc(lenB/2),n);
    for(let c=0;c<channels;c++)out[c]!.push(...rest[c]!.slice(0,lenA-tailA));
    if(overlap){
      const m=Math.min(tailA,headB);
      for(let c=0;c<channels;c++)out[c]!.push(...rest[c]!.slice(lenA-tailA,lenA-m));
      for(let i=0;i<m;i++){
        const g0=naiveGain(c1,m-1-i,m),g1=naiveGain(c2,i,m);
        for(let c=0;c<channels;c++)out[c]!.push(store(fusedMultiplyAdd(rest[c]![lenA-m+i]!,g0,g1*next[c]![i]!,53)));
      }
      rest=next.map(channel=>channel.slice(m));
    }else{
      for(let i=0;i<tailA;i++){const g=naiveGain(c1,tailA-1-i,tailA);for(let c=0;c<channels;c++)out[c]!.push(store(rest[c]![lenA-tailA+i]!*g));}
      for(let i=0;i<headB;i++){const g=naiveGain(c2,i,headB);for(let c=0;c<channels;c++)out[c]!.push(store(next[c]![i]!*g));}
      rest=next.map(channel=>channel.slice(headB));
    }
  }
  for(let c=0;c<channels;c++)out[c]!.push(...rest[c]!);
  return out;
}
const read=(view:DataView,offset:number,format:string)=>{switch(format.replace(/p$/,'')){case 's16':return view.getInt16(offset,true);case 's32':return view.getInt32(offset,true);case 'flt':return view.getFloat32(offset,true);default:return view.getFloat64(offset,true);}};
const write=(view:DataView,offset:number,format:string,value:number)=>{switch(format.replace(/p$/,'')){case 's16':view.setInt16(offset,value,true);break;case 's32':view.setInt32(offset,value,true);break;case 'flt':view.setFloat32(offset,value,true);break;default:view.setFloat64(offset,value,true);}};
/** A clip split into frames of the given spans, in `format`. */
function source(clip:Clip,format:AudioGraphSampleFormat,spans:readonly number[]){
  const channels=clip.length,total=clip[0]!.length,width=formats[format.replace(/p$/,'')]!.width,planar=format.endsWith('p');let position=0,index=0;
  return {async next():Promise<AudioGraphFrame|null>{
    if(position>=total)return null;
    const samples=Math.min(spans[index++%spans.length]!,total-position);
    const planes=planar?clip.map(()=>new Uint8Array(samples*width)):[new Uint8Array(samples*width*channels)];
    for(let i=0;i<samples;i++)for(let c=0;c<channels;c++){const plane=planar?planes[c]!:planes[0]!;write(new DataView(plane.buffer),(planar?i:i*channels+c)*width,format,clip[c]![position+i]!);}
    const frame:AudioGraphFrame={format,channels,sampleRate:8000,samples,planes,pts:BigInt(position)};position+=samples;return frame;
  }};
}
async function run(description:string,clips:readonly Clip[],format:AudioGraphSampleFormat,spans:readonly number[],options=limits){
  const layout=clips[0]!.length===1?mono:stereo;
  const plan=compileAudioFilterComplex(description).plan(clips.map(()=>({format,sampleRate:8000,layout})),[{format}]);
  const frames:AudioGraphFrame[]=[];
  await plan.run(clips.map((clip,index)=>source(clip,format,spans.map(span=>span+index))),(_output,frame)=>{if(frame)frames.push(frame);},options);
  const channels=clips[0]!.length,planar=format.endsWith('p'),width=formats[format.replace(/p$/,'')]!.width,out:Clip=Array.from({length:channels},()=>[]);
  let pts=0n;
  for(const frame of frames){
    expect(frame.pts).toBe(pts);pts+=BigInt(frame.samples);
    for(let i=0;i<frame.samples;i++)for(let c=0;c<channels;c++){const plane=planar?frame.planes[c]!:frame.planes[0]!;out[c]!.push(read(new DataView(plane.buffer,plane.byteOffset,plane.byteLength),(planar?i:i*channels+c)*width,format));}
  }
  return {plan,out};
}
function clip(rnd:()=>number,channels:number,length:number,format:string,scale=1):Clip{
  const kind=format.replace(/p$/,'');
  return Array.from({length:channels},()=>Array.from({length},()=>{const v=(rnd()*2-1)*scale;return kind==='s16'?Math.round(v*32767):kind==='s32'?Math.round(v*2147483647):kind==='flt'?Math.fround(v):v;}));
}
describe('option parsing',()=>{
  it('parses acrossfade options with aliases, positional values, curve names and numbers, and refuses like Native',()=>{
    expect(parseAudioGraphFilter('acrossfade',null)).toEqual({filter:'acrossfade',inputs:2,nbSamples:44100,duration:0n,overlap:true,curve1:'tri',curve2:'tri'});
    expect(parseAudioGraphFilter('acrossfade','3:1000:0.5:0:squ:par')).toEqual({filter:'acrossfade',inputs:3,nbSamples:1000,duration:500000n,overlap:false,curve1:'squ',curve2:'par'});
    expect(parseAudioGraphFilter('acrossfade','n=2:ns=7:d=250ms:o=off:c1=-1:c2=5')).toMatchObject({inputs:2,nbSamples:7,duration:250000n,overlap:false,curve1:'nofade',curve2:'ipar'});
    expect(parseAudioGraphFilter('acrossfade','curve1=15:curve2=19:nb_samples=3:ns=4')).toMatchObject({curve1:'desi',curve2:'quat',nbSamples:4});
    for(const [text,pattern]of [['ns=0',/out of range/],['ns=214748365',/out of range/],['d=61',/out of range/],['c1=23',/out of range/],['c2=-2',/out of range/],['inputs=0',/out of range/],['o=2',/boolean/],['bogus=1',/not found/],['enable=1',/timeline/],['d=abc',/as duration/]] as const){
      expect(()=>parseAudioGraphFilter('acrossfade',text),text).toThrow(AudioGraphOptionError);expect(()=>parseAudioGraphFilter('acrossfade',text),text).toThrow(pattern);
    }
    for(const [index,name]of ['tri','qsin','esin','hsin','log','ipar','qua','cub','squ','cbr','par','exp','iqsin','ihsin','dese','desi','losi','sinc','isinc','quat','quatr','qsin2','hsin2'].entries()){
      if(curves.includes(name as Curve)){expect(parseAudioGraphFilter('acrossfade',`c1=${name}:c2=${index}`)).toMatchObject({curve1:name,curve2:name});continue;}
      for(const text of [`c1=${name}`,`c2=${index}`])expect(()=>parseAudioGraphFilter('acrossfade',text),text).toThrow(`acrossfade curve ${name} requires unimplemented libm functions`);
    }
    expect(()=>parseAudioGraphFilter('acrossfade','ns=10*2')).toThrow(/integer constants/);
  });
});
describe('arithmetic',()=>{
  it('uses the afade gains, with ipar fused as on the reference, and matches a naive restatement for every curve and range',()=>{
    let fusedDiffers=0;
    for(const range of [1,2,17,301,1000,4410])for(let index=-1;index<=range+1;index++)for(const curve of curves){
      const expected=naiveGain(curve,index,range);
      if(curve!=='ipar')expect(afadeGain(curve,BigInt(index),BigInt(range),0,1),`${curve} ${index}/${range}`).toBe(expected);
      else if(afadeGain(curve,BigInt(index),BigInt(range),0,1)!==expected)fusedDiffers++;
    }
    // The fused ipar differs from afade's unfused formula on a share of indices, as the reference's fmsub does.
    expect(fusedDiffers).toBeGreaterThan(100);
  });
  it('crossfades like the restatement for every curve pair, format, overlap mode and frame split, with two and three inputs',async()=>{
    const rnd=random(91);let checked=0;
    for(const format of ['s16','s16p','s32','s32p','flt','fltp','dbl','dblp'] as const)for(const [c1,c2]of [['tri','tri'],['squ','par'],['ipar','desi'],['qua','quat'],['nofade','cub'],['ipar','nofade']] as const)for(const overlap of [true,false]){
      const channels=format.endsWith('p')?2:1+checked%2,scale=format.startsWith('s32')&&c1==='nofade'?0.45:format.startsWith('s32')?0.5:1;
      const clips=[clip(rnd,channels,300+Math.floor(rnd()*200),format,scale),clip(rnd,channels,250+Math.floor(rnd()*200),format,scale)];
      for(const spans of [[64],[7,31],[500]]){
        const n=40+Math.floor(rnd()*120),{out}=await run(`acrossfade=ns=${n}:o=${overlap?1:0}:c1=${c1}:c2=${c2}`,clips,format,spans);
        expect(out,`${format} ${c1}/${c2} overlap=${overlap} spans=${spans}`).toEqual(naive(clips,n,overlap,c1,c2,format));checked++;
      }
    }
    for(const overlap of [true,false])for(const lengths of [[400,500,300],[400,150,300],[30,500,60]]){
      const clips=lengths.map(length=>clip(rnd,1,length,'flt'));
      const {out}=await run(`acrossfade=n=3:ns=80:o=${overlap?1:0}:c1=ipar:c2=squ`,clips,'flt',[50]);
      expect(out,`${lengths} overlap=${overlap}`).toEqual(naive(clips,80,overlap,'ipar','squ','flt'));checked++;
    }
    expect(checked).toBe(8*6*2*3+6);
  });
  it('wraps s16 results like fcvtzs plus strh when gains sum above one, and refuses s32 results outside int32',async()=>{
    const loud:Clip=[Array.from({length:400},(_,i)=>i%2?30000:-30000)];
    const {out}=await run('acrossfade=ns=200:c1=nofade:c2=nofade',[loud,loud],'s16',[100]);
    expect(out[0]!.slice(200,210)).toEqual(Array(10).fill(0).map((_,i)=>i%2?-5536:5536));
    expect(out).toEqual(naive([loud,loud],200,true,'nofade','nofade','s16'));
    const big:Clip=[Array(300).fill(2000000000)];
    await expect(run('acrossfade=ns=100:c1=nofade:c2=nofade',[big,big],'s32',[64])).rejects.toThrow('acrossfade s32 results outside the int32 range depend on Native vectorisation, which is not implemented');
  });
});
describe('graph planning and execution',()=>{
  it('negotiates the afade format list across every pad and refuses mismatched streams, zero-sample durations, non-finite samples and budgets',async()=>{
    const graph=compileAudioFilterComplex('acrossfade=d=0.01');
    expect(graph.plan([{format:'u8',sampleRate:8000,layout:mono},{format:'u8',sampleRate:8000,layout:mono}],[{format:'u8'}]).conversions).toEqual([{from:'u8',to:'s16'},{from:'u8',to:'s16'},{from:'s16',to:'u8'}]);
    expect(graph.plan([{format:'s32',sampleRate:8000,layout:mono},{format:'dbl',sampleRate:8000,layout:mono}],[{format:'dbl'}]).conversions).toEqual([{from:'dbl',to:'s32'},{from:'s32',to:'dbl'}]);
    expect(graph.plan([{format:'fltp',sampleRate:8000,layout:stereo},{format:'fltp',sampleRate:8000,layout:stereo}],[{format:'s16'}]).conversions).toEqual([{from:'fltp',to:'s16'}]);
    expect(()=>graph.plan([{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:16000,layout:mono}],[{format:'s16'}])).toThrow('acrossfade inputs with different sample rates need the automatic aresample conversion Native inserts, which is not implemented');
    expect(()=>graph.plan([{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:8000,layout:stereo}],[{format:'s16'}])).toThrow('acrossfade inputs with different channel layouts need the automatic aresample remix Native inserts, which is not implemented');
    expect(()=>compileAudioFilterComplex('acrossfade=d=10us').plan([{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:8000,layout:mono}],[{format:'s16'}])).toThrow('acrossfade duration rounds to zero samples at 8000 Hz');
    const nan:Clip=[Array(100).fill(Number.NaN)];
    await expect(run('acrossfade=ns=10',[nan,nan],'flt',[50])).rejects.toThrow('Non-finite acrossfade input is not implemented');
    const rnd=random(5),long=[clip(rnd,1,5000,'s16'),clip(rnd,1,5000,'s16')];
    await expect(run('acrossfade=ns=4000',long,'s16',[100],{...limits,maxResidentBytes:4000})).rejects.toThrow('maxResidentBytes');
    await expect(run('acrossfade=ns=4000',long,'s16',[100],{...limits,maxFrameBytes:4000})).rejects.toThrow('maxFrameBytes');
    const controller=new AbortController();controller.abort();
    await expect(run('acrossfade=ns=100',long,'s16',[100],{...limits,signal:controller.signal} as typeof limits)).rejects.toThrow();
    expect(new AudioGraphError('x')).toBeInstanceOf(Error);
  });
  it('passes a single input through and emits contiguous timestamps from zero whatever the input timestamps',async()=>{
    const rnd=random(8),one=[clip(rnd,1,777,'s16')];
    const {out}=await run('acrossfade=inputs=1',one,'s16',[100]);
    expect(out).toEqual(one[0]);
  });
});
