import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {acompressor} from '../../packages/avfilter/src/audio/acompressor.js';
import {agate} from '../../packages/avfilter/src/audio/agate.js';
import {darwinExp,darwinLog} from '../../packages/avfilter/src/audio/darwin-libm.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const F=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
/** hermite_interpolation as af_sidechaincompress.o/af_agate.o compute it: the fmadd sites of the object code, every other operation in C order. */
function hermite(x:number,x0:number,x1:number,p0:number,p1:number,m0:number,m1:number):number {
  const width=x1-x0,t=(x-x0)/width;
  m0*=width;m1*=width;
  const t2=t*t,t3=t2*t,ct0=p0,ct1=m0;
  const ct2=F(3,p1,F(-3,p0,-2*m0))-m1,ct3=F(-2,p1,F(2,p0,m0))+m1;
  return F(ct1,t,F(ct3,t3,ct2*t2))+ct0;
}
type Options=Record<string,number>;
/** compressor_config_output + compressor() over interleaved doubles, with level_sc = level_in. */
function compressorReference(o:Options,rate:number,src:readonly number[],channels:number):number[] {
  const thres=darwinLog(o.threshold!),linKneeStart=o.threshold!/Math.sqrt(o.knee!),linKneeStop=o.threshold!*Math.sqrt(o.knee!);
  const adjKneeStart=linKneeStart*linKneeStart,adjKneeStop=linKneeStop*linKneeStop,kneeStart=darwinLog(linKneeStart),kneeStop=darwinLog(linKneeStop);
  const compressedKneeStart=(kneeStart-thres)/o.ratio!+thres,compressedKneeStop=(kneeStop-thres)/o.ratio!+thres;
  const attackCoeff=Math.min(1.,1./(o.attack!*rate/4000.)),releaseCoeff=Math.min(1.,1./(o.release!*rate/4000.));
  let linSlope=0;const dst:number[]=[];
  for(let i=0;i<src.length/channels;i++){
    const frame=src.slice(i*channels,(i+1)*channels);let abs=Math.abs(frame[0]!*o.levelIn!),gain=1.0;
    if(o.link===1)for(let c=1;c<channels;c++)abs=Math.max(Math.abs(frame[c]!*o.levelIn!),abs);
    else{for(let c=1;c<channels;c++)abs+=Math.abs(frame[c]!*o.levelIn!);abs/=channels;}
    if(o.detection)abs*=abs;
    linSlope=F(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
    const detected=o.mode?linSlope<(o.detection?adjKneeStop:linKneeStop):linSlope>(o.detection?adjKneeStart:linKneeStart);
    if(linSlope>0.0&&detected){
      let slope=darwinLog(linSlope);if(o.detection)slope*=0.5;
      let g=(slope-thres)/o.ratio!+thres;const delta=1.0/o.ratio!;
      if(o.mode){if(o.knee!>1.0&&slope>kneeStart)g=hermite(slope,kneeStop,kneeStart,kneeStop,compressedKneeStart,1.0,delta);}
      else if(o.knee!>1.0&&slope<kneeStop)g=hermite(slope,kneeStart,kneeStop,kneeStart,compressedKneeStop,1.0,delta);
      gain=darwinExp(g-slope);
    }
    for(let c=0;c<channels;c++)dst.push(F(gain*o.makeup!,o.mix!,1.-o.mix!)*(frame[c]!*o.levelIn!));
  }
  return dst;
}
/** agate_config_input + gate() over interleaved doubles, with level_sc = level_in and no timeline. */
function gateReference(o:Options,rate:number,src:readonly number[],channels:number):number[] {
  const linThreshold=o.detection?o.threshold!*o.threshold!:o.threshold!,root=Math.sqrt(o.knee!);
  const attackCoeff=Math.min(1.,1./(o.attack!*rate/4000.)),releaseCoeff=Math.min(1.,1./(o.release!*rate/4000.));
  const linKneeStop=linThreshold*root,linKneeStart=linThreshold/root,thres=darwinLog(linThreshold),kneeStart=darwinLog(linKneeStart),kneeStop=darwinLog(linKneeStop);
  let linSlope=0;const dst:number[]=[];
  for(let i=0;i<src.length/channels;i++){
    const frame=src.slice(i*channels,(i+1)*channels);let abs=Math.abs(frame[0]!*o.levelIn!),gain=1.0;
    if(o.link===1)for(let c=1;c<channels;c++)abs=Math.max(Math.abs(frame[c]!*o.levelIn!),abs);
    else{for(let c=1;c<channels;c++)abs+=Math.abs(frame[c]!*o.levelIn!);abs/=channels;}
    if(o.detection)abs*=abs;
    linSlope=F(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
    const detected=o.mode?linSlope>linKneeStart:linSlope<linKneeStop;
    if(linSlope>0.0&&detected){
      const slope=darwinLog(linSlope),tratio=o.ratio!;let g=F(slope-thres,tratio,thres);
      if(o.mode){if(o.knee!>1.&&slope<kneeStop)g=hermite(slope,kneeStop,kneeStart,F(kneeStop-thres,tratio,thres),kneeStart,tratio,1.);}
      else if(o.knee!>1.&&slope>kneeStart)g=hermite(slope,kneeStart,kneeStop,F(kneeStart-thres,tratio,thres),kneeStop,tratio,1.);
      gain=Math.max(o.range!,darwinExp(g-slope));
    }
    const factor=o.levelIn!*gain*o.makeup!;
    for(let c=0;c<channels;c++)dst.push(frame[c]!*factor);
  }
  return dst;
}
/** Sections of loud, quiet and silent signal so every detector branch is taken. */
const signal=(samples:number,channels:number)=>Array.from({length:samples*channels},(_,i)=>{const n=Math.floor(i/channels),c=i%channels,section=Math.floor(n/150)%4;return i===0?-0:[0.9,0.2,0.01,0][section]!*Math.sin(n*0.05+c*0.7)+(n%97===0?0.95:0);});
function packed(values:readonly number[],channels:number,offset:number,samples:number,rate=44100):AudioFrameData {
  const plane=new Uint8Array(samples*channels*8),view=new DataView(plane.buffer);
  for(let i=0;i<samples*channels;i++)view.setFloat64(i*8,values[offset*channels+i]!,true);
  return {sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':'unspecified',sampleFormat:'dbl',samples,planes:[plane],pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}};
}
const read=(frames:readonly AudioFrameData[])=>frames.flatMap(frame=>{const plane=frame.planes[0]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);return Array.from({length:plane.byteLength/8},(_,i)=>view.getFloat64(i*8,true));});
const hex=(values:readonly number[])=>values.map(value=>Object.is(value,-0)?'-0':value.toString(16));
it('parses defaults, positional shorthand in AVOption order, unit constants and native bounds, and refuses every unimplemented form',()=>{
  expect(acompressor.parse('acompressor')).toEqual({name:'acompressor',levelIn:1,mode:0,threshold:0.125,ratio:2,attack:20,release:250,makeup:1,knee:2.82843,link:0,detection:1,levelSc:1,mix:1});
  expect(agate.parse('agate')).toEqual({name:'agate',levelIn:1,mode:0,range:0.06125,threshold:0.125,ratio:2,attack:20,release:250,makeup:1,knee:2.828427125,detection:1,link:0,levelSc:1});
  expect(acompressor.parse('acompressor=2:upward:0.5:4:1:50:1:1:maximum:peak:1:0.5')).toMatchObject({levelIn:2,mode:1,threshold:0.5,ratio:4,attack:1,release:50,makeup:1,knee:1,link:1,detection:0,levelSc:1,mix:0.5});
  // agate declares detection before link.
  expect(agate.parse('agate=2:1:0.2:0.3:3:1:50:1:1:0:1:4')).toMatchObject({levelIn:2,mode:1,range:0.2,threshold:0.3,ratio:3,attack:1,release:50,makeup:1,knee:1,detection:0,link:1,levelSc:4});
  expect(acompressor.parse('acompressor=0.5:threshold=1e-1:mode=+1:mix=-0: ratio = 3 ')).toMatchObject({levelIn:0.5,threshold:0.1,mode:1,ratio:3});
  expect(Object.is(acompressor.parse('acompressor=mix=-0').mix,-0)).toBe(true);
  expect(acompressor.parse('acompressor=threshold=0.000976563:ratio=20:attack=2000:release=9000:knee=8:makeup=64:level_in=64')).toMatchObject({threshold:0.000976563,ratio:20,attack:2000,release:9000,knee:8,makeup:64,levelIn:64});
  expect(agate.parse('agate=threshold=0:range=0:ratio=9000:attack=9000')).toMatchObject({threshold:0,range:0,ratio:9000,attack:9000});
  expect(acompressor.parse('acompressor=0.5:')).toMatchObject({levelIn:0.5});
  expect(Object.isFrozen(acompressor.parse('acompressor'))).toBe(true);expect(Object.isFrozen(agate.parse('agate'))).toBe(true);
  const refusals:[string,string][]=[
    ['acompressor=threshold=0','Value 0 for acompressor option threshold out of range [0.000976563 - 1]'],['acompressor=ratio=20.5','Value 20.5 for acompressor option ratio out of range [1 - 20]'],
    ['acompressor=level_in=0.0156','Value 0.0156 for acompressor option level_in out of range [0.015625 - 64]'],['acompressor=attack=2001','Value 2001 for acompressor option attack out of range [0.01 - 2000]'],
    ['acompressor=link=2','Value 2 for acompressor option link out of range [0 - 1]'],['agate=ratio=9001','Value 9001 for agate option ratio out of range [1 - 9000]'],['agate=attack=9001','Value 9001 for agate option attack out of range [0.01 - 9000]'],
    ['acompressor=mode=foo','Only downward, upward or an integer are implemented for acompressor mode: foo'],['agate=detection=0.5','Only peak, rms or an integer are implemented for agate detection: 0.5'],
    ['acompressor=threshold=-20dB','Only plain decimal acompressor threshold values are implemented: -20dB'],['acompressor=threshold=1/8','Only plain decimal acompressor threshold values are implemented: 1/8'],
    ['acompressor=attack=1k','Only plain decimal acompressor attack values are implemented: 1k'],['acompressor=ratio=0x2','Only plain decimal acompressor ratio values are implemented: 0x2'],['acompressor=ratio=default','Only plain decimal acompressor ratio values are implemented: default'],
    ['acompressor=threshold=','Only plain decimal acompressor threshold values are implemented: '],['acompressor=1:0:0.5:2:20:250:1:2:0:1:1:1:9',"No acompressor option name near '9'"],['acompressor=threshold=0.5:2',"No acompressor option name near '2'"],
    ['acompressor=foo=1','Unsupported acompressor option: foo'],['acompressor=threads=2','Unsupported acompressor option: threads'],['agate=sidechain=1','Unsupported agate option: sidechain'],
    ['acompressor=enable=1','acompressor timeline enable is not implemented'],['agate=enable=1','agate timeline enable is not implemented'],['agate=enable=gte(t\\,1)','Quoted or escaped agate options are not implemented'],
    ["acompressor=threshold='0.5'",'Quoted or escaped acompressor options are not implemented'],['agate=mode=upward:threshold=0','agate upward mode with threshold 0 produces NaN gain; not implemented'],['agate=mode=upward:threshold=1e-170','agate upward mode with an rms threshold that squares to 0 produces NaN gain; not implemented'],
    ['acompressorx','Unsupported audio filter: acompressorx'],['agatex=1','Unsupported audio filter: agatex=1']
  ];
  for(const [text,message]of refusals){const parse=()=>text.startsWith('agate')?agate.parse(text):acompressor.parse(text);expect(parse,text).toThrow(AudioFilterError);expect(parse,text).toThrow(message);}
  for(const [text,message]of refusals.slice(0,-2))expect(()=>compileAudioFilterChain(text),text).toThrow(message);
  for(const text of ['sidechaincompress','sidechaingate','sidechaincompress=threshold=0.1'])expect(()=>compileAudioFilterChain(text),text).toThrow(`Unsupported audio filter: ${text}`);
});
it('negotiates pinned packed dbl for every input and encoder format and declares stateful, rate-fixed capabilities',()=>{
  for(const filter of ['acompressor','agate'])for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])for(const output of ['u8','s16','s32','flt','dbl'] as AudioSampleFormat[]){
    const chain=compileAudioFilterChain(filter,{outputSampleFormat:output});
    expect(chain.negotiatedSampleFormats(format),`${filter} ${format}->${output}`).toEqual(['dbl']);expect(chain.nativeFormatLists).toBe(true);
  }
  expect(compileAudioFilterChain('volume=0.5,acompressor,asetnsamples=4').negotiatedSampleFormats('s16')).toEqual(['flt','dbl','dbl']);
  expect(compileAudioFilterChain('agate,acompressor=mode=upward').negotiatedSampleFormats('fltp')).toEqual(['dbl','dbl']);
  for(const filter of ['acompressor','agate']){
    const chain=compileAudioFilterChain(filter);
    expect(chain.capabilities[0]).toMatchObject({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:false,stateless:false,changesRate:false});
    expect(()=>chain.rateBoundary('s16',8000,16000)).toThrow(`${filter} with sample rate conversion is not implemented`);
    expect(()=>chain.apply({sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',samples:1,planes:[new Uint8Array(2)],pts:null},{maxFrameBytes:64})).toThrow(`${filter} requires stream processing`);
    for(const [sampleRate,channels,channelLayout]of [[8000,1,'mono'],[44100,2,'stereo'],[96000,3,'unspecified'],[8000,2,'2 channels (FL+FC)'],[8000,6,'5.1']] as const)expect(()=>chain.validateInputFormat({sampleRate,channels,channelLayout})).not.toThrow();
    expect(chain.planSamples(13n,8000,{channels:2})).toMatchObject({samples:13n,buffers:[]});expect(chain.packetSections(13n,4n,8000,true,2)).toEqual([{samples:13n,span:4n}]);
    const [entry]=chain.plannedReservations({sampleRate:8000,channels:2,sampleFormat:'s16'},{samples:1000n,channels:2,configuredInput:true});
    expect(entry!.reservation).toEqual({frames:1,buffers:[],stateBytes:8n});
  }
});
it('matches an independent restatement of the C loops (exact FMA, reference libm) bit for bit, invariant to frame splits',async()=>{
  const total=1200;
  const cases:[typeof acompressor|typeof agate,string,(o:Options,rate:number,src:readonly number[],channels:number)=>number[]][]=[
    ...['acompressor','acompressor=threshold=0.05:ratio=8:attack=1:release=10:makeup=2:knee=4','acompressor=mode=upward:detection=peak:link=maximum:mix=0.5:threshold=0.3','acompressor=2:1:0.01:20:0.01:0.01:3:8:0:0:1:0.75','acompressor=knee=1:ratio=1:mix=0'].map(text=>[acompressor,text,compressorReference] as [typeof acompressor,string,typeof compressorReference]),
    ...['agate','agate=threshold=0.3:range=0.01:ratio=4:attack=1:release=10:knee=1','agate=mode=upward:threshold=0.2:ratio=3:detection=peak:link=maximum','agate=threshold=0:makeup=2','agate=2:1:0.5:0.05:1.5:0.01:0.01:4:8:1:1:1'].map(text=>[agate,text,gateReference] as [typeof agate,string,typeof gateReference])
  ];
  for(const [descriptor,text,reference]of cases)for(const channels of [1,2,3]){
    const step=descriptor.parse(text) as never,values=signal(total,channels),expected=hex(reference(step,44100,values,channels));
    for(const sizes of [[total],[1,2,3,500,694],[7,1193],Array<number>(12).fill(100)]){
      const frames:AudioFrameData[]=[];let offset=0;for(const samples of sizes){frames.push(packed(values,channels,offset,samples));offset+=samples;}
      const output=await collect((descriptor.stream as (...args:unknown[])=>AsyncIterable<AudioFrameData>)(step,input(...frames),{maxFrameBytes:1<<20},undefined,()=>'dbl'));
      expect(output.map(frame=>frame.samples)).toEqual(sizes);expect(output.map(frame=>frame.pts)).toEqual(frames.map(frame=>frame.pts));
      expect(hex(read(output)),`${text} ${channels}ch ${sizes.length}`).toEqual(expected);
    }
  }
});
it('runs through the chain from planar integer input, leaves inputs untouched and owns its output planes',async()=>{
  const chain=compileAudioFilterChain('asetnsamples=3:p=0,acompressor=threshold=0.01:attack=0.01',{outputSampleFormat:'s16'}),samples=10,left=new Uint8Array(samples*2),right=new Uint8Array(samples*2);
  for(let n=0;n<samples;n++){new DataView(left.buffer).setInt16(n*2,(n*7919)%32768-16384,true);new DataView(right.buffer).setInt16(n*2,(n*104729)%32768-16384,true);}
  const copies=[left.slice(),right.slice()],frame:AudioFrameData={sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16p',samples,planes:[left,right],pts:{value:0n,timeBase:{num:1n,den:8000n}}};
  const output=await collect(chain.process(input(frame),{maxFrameBytes:4096}));
  expect([left,right]).toEqual(copies);expect(output.map(entry=>[entry.samples,entry.sampleFormat])).toEqual([[3,'dbl'],[3,'dbl'],[3,'dbl'],[1,'dbl']]);
  expect(output.every(entry=>entry.planes.every(plane=>plane.buffer!==left.buffer&&plane.buffer!==right.buffer))).toBe(true);
  const interleaved=Array.from({length:samples*2},(_,i)=>new DataView((i%2?right:left).buffer).getInt16(Math.floor(i/2)*2,true)/32768);
  expect(hex(read(output))).toEqual(hex(compressorReference(acompressor.parse('acompressor=threshold=0.01:attack=0.01') as never,8000,interleaved,2)));
  expect(await collect(chain.process(input(),{maxFrameBytes:64,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',pts:null}}))).toEqual([]);
});
it('refuses non-finite input and gain, unstable formats, oversized frames and cancellation explicitly',async()=>{
  const run=(descriptor:typeof acompressor|typeof agate,text:string,frames:AudioFrameData[],options:{maxFrameBytes:number;signal?:AbortSignal}={maxFrameBytes:1<<16})=>collect((descriptor.stream as (...args:unknown[])=>AsyncIterable<AudioFrameData>)(descriptor.parse(text),input(...frames),options,undefined,()=>'dbl'));
  for(const [descriptor,name]of [[acompressor,'acompressor'],[agate,'agate']] as const){
    for(const value of [Number.NaN,Infinity,-Infinity])await expect(run(descriptor,name,[packed([0.5,value],1,0,2)]),String(value)).rejects.toThrow(`Non-finite ${name} input is not yet supported`);
    await expect(run(descriptor,name,[packed(signal(8,2),2,0,8),packed(signal(8,1),1,0,8)])).rejects.toThrow(`${name} requires a stable sample rate and channel count`);
    await expect(run(descriptor,name,[packed(signal(8,1),1,0,4),packed(signal(8,1),1,4,4,8000)])).rejects.toThrow(`${name} requires a stable sample rate and channel count`);
    await expect(run(descriptor,name,[packed(signal(8,2),2,0,8)],{maxFrameBytes:127})).rejects.toThrow('Converted audio frame exceeds allocation limit');
    const controller=new AbortController();controller.abort(new Error('stopped'));
    await expect(run(descriptor,name,[packed(signal(8,2),2,0,8)],{maxFrameBytes:4096,signal:controller.signal})).rejects.toThrow('stopped');
  }
  // An exp() overflow makes native's gain infinite; the stream stops instead of emitting inf/NaN samples.
  await expect(run(agate,'agate=mode=upward:ratio=9000:threshold=0.3',[packed(signal(400,1),1,0,400)])).rejects.toThrow('agate gain is not finite; non-finite output is not implemented');
});
