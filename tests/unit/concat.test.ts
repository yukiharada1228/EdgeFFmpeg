import {describe,expect,it} from 'vitest';
import {ConcatError,ConcatTimeline,CONCAT_TIME_BASE,concatFilterPads,concatPads,configureConcatVideoOutput,parseConcatOptions,parseFilterTopology} from '@edge-ffmpeg/avfilter';
import type {ConcatSettings} from '@edge-ffmpeg/avfilter';
import {muxFrameHashStreams} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {createHash} from 'node:crypto';

/** Deterministic pseudo-random generator (xorshift32). */
function random(seed:number){let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};}
const error=(run:()=>unknown):ConcatError=>{try{run();}catch(caught){if(caught instanceof ConcatError)return caught;throw caught;}throw new Error('expected a ConcatError');};

describe('concat options',()=>{
 it('parses defaults, positional values, expressions, llrint rounding and booleans like av_opt_set',()=>{
  expect(parseConcatOptions(null)).toEqual({segments:2,video:1,audio:0,unsafe:false});
  expect(parseConcatOptions('3:0:2')).toEqual({segments:3,video:0,audio:2,unsafe:false});
  expect(parseConcatOptions('n=2:v=1:a=1:unsafe=1')).toEqual({segments:2,video:1,audio:1,unsafe:true});
  expect(parseConcatOptions('2:1:0:yes')).toMatchObject({unsafe:true});
  expect(parseConcatOptions('unsafe=off')).toMatchObject({unsafe:false});
  // AV_OPT_TYPE_INT: llrint of the checked double (round half to even), expressions and the default/max/min constants.
  expect(parseConcatOptions('n=2.5').segments).toBe(2);
  expect(parseConcatOptions('n=3.5').segments).toBe(4);
  expect(parseConcatOptions('n=1+1').segments).toBe(2);
  expect(parseConcatOptions('n=default+1').segments).toBe(3);
  expect(parseConcatOptions('n=min*3:v=max/max').segments).toBe(3);
  expect(parseConcatOptions(' n = 4 : a = 1 ')).toMatchObject({segments:4,audio:1});
  // Later values override earlier ones.
  expect(parseConcatOptions('n=3:n=2').segments).toBe(2);
  expect(parseConcatOptions('n=ld(0)+2').segments).toBe(2);
 });
 it('fails like Native: statuses and messages of the option layer and of init',()=>{
  const cases:[string,number,RegExp][]=[
   ['n=0',222,/Error applying option 'n' to filter 'concat': Result too large/],['v=-1',222,/option 'v'.*Result too large/],['a=2147483648',222,/option 'a'/],
   ['n=foo',234,/option 'n' to filter 'concat': Invalid argument/],['n=',234,/Invalid argument/],['n=0/0',234,/Invalid argument/],
   ['unsafe=2',234,/option 'unsafe'/],['unsafe=auto',234,/option 'unsafe'/],['x=1',8,/Option not found/],
   ['2:1:0:1:5',234,/No option name near '5'/],['v=0:a=0',178,/zero outputs/],['enable=1',176,/Timeline \('enable' option\) not supported with filter 'concat'/],
  ];
  for(const [args,status,message]of cases){const failure=error(()=>parseConcatOptions(args));expect(failure.exitCode,args).toBe(status);expect(failure.diagnostic,args).toBe('invalid-arguments');expect(failure.message,args).toMatch(message);}
 });
 it('refuses what the port does not reproduce with exit 1',()=>{
  for(const [args,message]of [['threads=2',/generic option threads/],["n='2'",/Quoted or escaped/],['/n=file',/loading the value from a file/],['n=17:v=1:a=1',/more than 32 input pads/],['n=1:v=33',/more than 32/]] as const){
   const failure=error(()=>parseConcatOptions(args));expect(failure.exitCode,args).toBe(1);expect(failure.diagnostic,args).toBe('unsupported-filter');expect(failure.message,args).toMatch(message);
  }
  // A Native error later in the string still wins over an earlier refusal.
  expect(error(()=>parseConcatOptions('threads=2:x=1')).exitCode).toBe(8);
 });
});
describe('concat pads and configuration',()=>{
 it('names pads like init and resolves graph pad types',()=>{
  const pads=concatPads({segments:2,video:1,audio:2,unsafe:false});
  expect(pads.outputs.map(pad=>pad.name)).toEqual(['out:v0','out:a0','out:a1']);
  expect(pads.inputs.map(pad=>pad.name)).toEqual(['in0:v0','in0:a0','in0:a1','in1:v0','in1:a0','in1:a1']);
  expect(pads.inputs.map(pad=>[pad.segment,pad.output])).toEqual([[0,0],[0,1],[0,2],[1,0],[1,1],[1,2]]);
  const graph=parseFilterTopology('[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[v][a]',concatFilterPads);
  expect(graph.nodes[0]!.inputTypes).toEqual(['video','audio','video','audio']);
  expect(graph.nodes[0]!.outputTypes).toEqual(['video','audio']);
  expect(graph.outputs.map(pad=>pad.label)).toEqual(['v','a']);
 });
 it('configures video outputs like config_output: VFR on any differing rate field, SAR adoption and the segment-0 pad names',()=>{
  const settings:ConcatSettings={segments:3,video:1,audio:0,unsafe:false},link=(width:number,height:number,sar:[bigint,bigint],rate:[bigint,bigint])=>({width,height,sampleAspectRatio:{num:sar[0],den:sar[1]},frameRate:{num:rate[0],den:rate[1]}});
  expect(configureConcatVideoOutput(settings,0,[link(16,12,[0n,1n],[25n,1n]),link(16,12,[0n,1n],[25n,1n]),link(16,12,[0n,1n],[25n,1n])])).toEqual({width:16,height:12,sampleAspectRatio:{num:0n,den:1n},frameRate:{num:25n,den:1n},timeBase:CONCAT_TIME_BASE,variableRate:false});
  // Equal rates written differently still make the output VFR (field comparison).
  expect(configureConcatVideoOutput(settings,0,[link(16,12,[0n,1n],[25n,1n]),link(16,12,[0n,1n],[50n,2n]),link(16,12,[0n,1n],[25n,1n])]).frameRate).toEqual({num:1n,den:0n});
  // A zero SAR adopts the next segment's; a later zero numerator matches anything with the same denominator.
  expect(configureConcatVideoOutput(settings,0,[link(16,12,[0n,1n],[25n,1n]),link(16,12,[4n,3n],[25n,1n]),link(16,12,[4n,3n],[25n,1n])]).sampleAspectRatio).toEqual({num:4n,den:3n});
  expect(configureConcatVideoOutput(settings,0,[link(16,12,[4n,3n],[25n,1n]),link(16,12,[0n,3n],[25n,1n]),link(16,12,[4n,3n],[25n,1n])]).sampleAspectRatio).toEqual({num:4n,den:3n});
  const mismatch=error(()=>configureConcatVideoOutput({segments:2,video:2,audio:1,unsafe:false},1,[link(16,12,[0n,1n],[25n,1n]),link(8,12,[0n,1n],[25n,1n])]));
  expect(mismatch.exitCode).toBe(234);
  expect(mismatch.message).toBe('Input link in0:v1 parameters (size 8x12, SAR 0:1) do not match the corresponding output link in0:v1 parameters (16x12, SAR 0:1)');
  expect(error(()=>configureConcatVideoOutput(settings,0,[link(16,12,[1n,1n],[25n,1n]),link(16,12,[2n,1n],[25n,1n]),link(16,12,[1n,1n],[25n,1n])])).message).toMatch(/SAR 2:1\) do not match .* \(16x12, SAR 1:1\)/);
  const unsafe=error(()=>configureConcatVideoOutput({...settings,segments:2,unsafe:true},0,[link(16,12,[0n,1n],[25n,1n]),link(8,12,[0n,1n],[25n,1n])]));
  expect(unsafe.exitCode).toBe(1);expect(unsafe.message).toMatch(/unsafe=1 with mismatched segments is not implemented/);
  expect(()=>configureConcatVideoOutput(settings,1,[])).toThrow(RangeError);
 });
});
/** av_rescale_q(a, from, to) with AV_ROUND_NEAR_INF, restated on exact rationals: round(|a|*from/to) half away from zero. */
function nearest(a:bigint,num:bigint,den:bigint):bigint{const sign=a<0n?-1n:1n,magnitude=a*sign*num,twice=(2n*magnitude+den)/(2n*den);return sign*twice;}
const rescaleQ=(a:bigint,from:{num:bigint;den:bigint},to:{num:bigint;den:bigint})=>nearest(a,from.num*to.den,from.den*to.num);
interface NaiveInput {readonly audio:boolean;readonly timeBase:{num:bigint;den:bigint};readonly rate:number;readonly frames:readonly {pts:bigint;duration:bigint;samples:number}[]}
/** An independent restatement of avf_concat.c's timestamps: per segment, each output's frames shifted by the running delta, the
 * segment end as the maximum of the inputs' ends (last pts plus samples for audio, last pts scaled by n/(n-1) for video), and
 * silence in chunks of max(9600, rate/5) up to the segment end on every audio output but after the last segment. */
function naive(settings:ConcatSettings,inputs:readonly NaiveInput[]){
 const streams=settings.video+settings.audio,outputs:{pts:bigint;silence?:number}[][]=Array.from({length:streams},()=>[]);let delta=0n;
 for(let segment=0;segment<settings.segments;segment++){
  const ends:bigint[]=[];
  for(let stream=0;stream<streams;stream++){
   const input=inputs[segment*streams+stream]!;let end=0n;
   input.frames.forEach((frame,index)=>{
    const pts=rescaleQ(frame.pts,input.timeBase,CONCAT_TIME_BASE);outputs[stream]!.push({pts:pts+delta});
    if(input.audio)end=pts+rescaleQ(BigInt(frame.samples),{num:1n,den:BigInt(input.rate)},CONCAT_TIME_BASE);
    else{const count=BigInt(index+1);end=count>=2n?nearest(pts,count,count-1n):pts;}
   });
   ends.push(end);
  }
  const segmentEnd=ends.reduce((a,b)=>a>b?a:b);
  if(segment+1<settings.segments)for(let stream=settings.video;stream<streams;stream++){
   const input=inputs[segment*streams+stream]!,rateBase={num:1n,den:BigInt(input.rate)};let missing=rescaleQ(segmentEnd-ends[stream]!,CONCAT_TIME_BASE,rateBase),sent=0n;const chunk=BigInt(Math.max(9600,Math.floor(input.rate/5)));
   while(missing>0n){const count=missing<chunk?missing:chunk;outputs[stream]!.push({pts:ends[stream]!+delta+rescaleQ(sent,rateBase,CONCAT_TIME_BASE),silence:Number(count)});sent+=count;missing-=count;}
  }
  delta+=segmentEnd;
 }
 return outputs;
}
function port(settings:ConcatSettings,inputs:readonly NaiveInput[],order:(count:number)=>number){
 const streams=settings.video+settings.audio,timeline=new ConcatTimeline(settings,inputs.map(input=>({timeBase:input.timeBase,sampleRate:input.audio?input.rate:0}))),outputs:{pts:bigint;silence?:number}[][]=Array.from({length:streams},()=>[]);
 for(let segment=0;segment<settings.segments;segment++){
  expect(timeline.segment).toBe(segment);
  // Deliver the segment's frames in an arbitrary interleaving, then the statuses in an arbitrary order.
  const cursors=Array.from({length:streams},()=>0),pending=Array.from({length:streams},(_,stream)=>stream);
  while(pending.length){const pick=order(pending.length),stream=pending[pick]!,input=segment*streams+stream,frame=inputs[input]!.frames[cursors[stream]!];
   if(!frame){pending.splice(pick,1);continue;}
   cursors[stream]!++;const out=timeline.frame(input,frame);expect(out.output).toBe(stream);outputs[stream]!.push({pts:out.pts});}
  const closing=Array.from({length:streams},(_,stream)=>stream);let silence:readonly {output:number;pts:bigint;samples:number}[]=[];
  while(closing.length){const pick=order(closing.length),stream=closing.splice(pick,1)[0]!,result=timeline.end(segment*streams+stream);if(closing.length)expect(result).toEqual([]);else silence=result;}
  for(const entry of silence)outputs[entry.output]!.push({pts:entry.pts,silence:entry.samples});
 }
 expect(timeline.finished).toBe(true);
 return outputs;
}
describe('concat timestamps',()=>{
 it('matches an independent restatement over random segments, time bases, frame counts and delivery orders',()=>{
  const next=random(0x5eed);
  for(let round=0;round<300;round++){
   const settings:ConcatSettings={segments:1+Math.floor(next()*4),video:Math.floor(next()*3),audio:Math.floor(next()*3),unsafe:false};
   if(settings.video+settings.audio===0)continue;
   const rates=[8000,11025,22050,44100,48000,96000],videoBases=[{num:1n,den:25n},{num:1001n,den:30000n},{num:1n,den:90000n},{num:1n,den:7n}];
   const streamRates=Array.from({length:settings.audio},()=>rates[Math.floor(next()*rates.length)]!);
   const inputs:NaiveInput[]=[];
   for(let segment=0;segment<settings.segments;segment++){
    for(let stream=0;stream<settings.video;stream++){const timeBase=videoBases[Math.floor(next()*videoBases.length)]!,count=Math.floor(next()*6),start=BigInt(Math.floor(next()*3)),step=1n+BigInt(Math.floor(next()*3));inputs.push({audio:false,timeBase,rate:0,frames:Array.from({length:count},(_,index)=>({pts:start+BigInt(index)*step,duration:step,samples:0}))});}
    for(let stream=0;stream<settings.audio;stream++){const rate=streamRates[stream]!,frames:{pts:bigint;duration:bigint;samples:number}[]=[];let position=BigInt(Math.floor(next()*50));for(let count=Math.floor(next()*5);count>0;count--){const samples=1+Math.floor(next()*30000);frames.push({pts:position,duration:BigInt(samples),samples});position+=BigInt(samples);}inputs.push({audio:true,timeBase:{num:1n,den:BigInt(rate)},rate,frames});}
   }
   expect(port(settings,inputs,count=>Math.floor(next()*count)),JSON.stringify(settings)).toEqual(naive(settings,inputs));
  }
 });
 it('pads audio with silence in max(9600, rate/5) chunks, counts video segments by their mean duration, and adds the running delta',()=>{
  // One 25 fps video of 10 frames (end 400000 us) against 0.1 s of 8 kHz audio: 2400 samples of silence in one frame.
  const settings:ConcatSettings={segments:2,video:1,audio:1,unsafe:false},video={timeBase:{num:1n,den:25n},sampleRate:0},audio={timeBase:{num:1n,den:8000n},sampleRate:8000};
  const timeline=new ConcatTimeline(settings,[video,audio,video,audio]);
  for(let frame=0n;frame<10n;frame++)expect(timeline.frame(0,{pts:frame,duration:1n}).pts).toBe(frame*40000n);
  expect(timeline.frame(1,{pts:0n,duration:800n,samples:800}).pts).toBe(0n);
  expect(timeline.end(1)).toEqual([]);
  expect(timeline.end(0)).toEqual([{output:1,pts:100000n,samples:2400}]);
  expect(timeline.delta).toBe(400000n);
  expect(timeline.frame(2,{pts:0n,duration:1n})).toEqual({output:0,pts:400000n,duration:40000n});
  expect(timeline.frame(3,{pts:5n,duration:10n,samples:10})).toEqual({output:1,pts:400625n,duration:1250n});
  // A single-frame video segment ends at its own pts (nb_frames 1); 96 kHz chunks are rate/5 samples.
  const high=new ConcatTimeline({segments:2,video:1,audio:1,unsafe:false},[{timeBase:{num:1n,den:1n},sampleRate:0},{timeBase:{num:1n,den:96000n},sampleRate:96000},{timeBase:{num:1n,den:1n},sampleRate:0},{timeBase:{num:1n,den:96000n},sampleRate:96000}]);
  high.frame(0,{pts:1n,duration:1n});high.end(0);
  expect(high.end(1)).toEqual([{output:1,pts:0n,samples:19200},{output:1,pts:200000n,samples:19200},{output:1,pts:400000n,samples:19200},{output:1,pts:600000n,samples:19200},{output:1,pts:800000n,samples:19200}]);
  // Misuse is explicit: inputs outside the current segment, frames after EOF, frames without timestamps.
  const misuse=new ConcatTimeline({segments:2,video:1,audio:0,unsafe:false},[video,video]);
  expect(()=>misuse.frame(1,{pts:0n,duration:1n})).toThrow(/not in the current segment/);
  misuse.end(0);expect(()=>misuse.end(0)).toThrow(/not in the current segment/);
  expect(error(()=>misuse.frame(1,{pts:null as never,duration:1n})).exitCode).toBe(1);
  expect(()=>new ConcatTimeline(settings,[video,audio])).toThrow(RangeError);
  expect(()=>new ConcatTimeline(settings,[audio,audio,video,audio])).toThrow(RangeError);
 });
});
describe('multi-stream framehash muxing',()=>{
 it('writes ff_framehash_write_header and per-packet rows for framecrc and framemd5',async()=>{
  const packets:MediaPacket[]=[{streamIndex:0,data:Uint8Array.of(1,2,3),pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},{streamIndex:1,data:new Uint8Array(4),pts:-3n,dts:-3n,duration:2n,timeBase:{num:1n,den:8000n},flags:3}];
  const streams=[{type:'video' as const,timeBase:{num:1n,den:25n},codec:'rawvideo',width:16,height:12,sampleAspectRatio:{num:0n,den:1n}},{type:'audio' as const,timeBase:{num:1n,den:8000n},codec:'pcm_s16le',sampleRate:8000,channelLayout:'mono'}];
  const write=async(muxer:'framecrc'|'framemd5',bitexact:boolean)=>{const chunks:Uint8Array[]=[];let committed=false;await muxFrameHashStreams({async write(chunk:Uint8Array){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(){}},muxer,streams,(async function*(){yield* packets;})(),{maxWriteBytes:7,bitexact,metadataProfile:'ffmpeg-9.0.2'});expect(committed).toBe(true);return Buffer.concat(chunks).toString();};
  const header='#tb 0: 1/25\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: 16x12\n#sar 0: 0/1\n#tb 1: 1/8000\n#media_type 1: audio\n#codec_id 1: pcm_s16le\n#sample_rate 1: 8000\n#channel_layout_name 1: mono\n';
  // Adler-32 restated: a = 1 + sum, b = sum of the running a values, both mod 65521, seeded with zero (a starts at 0).
  const adler=(data:Uint8Array)=>{let a=0,b=0;for(const byte of data){a=(a+byte)%65521;b=(b+a)%65521;}return (b*65536+a)>>>0;};
  expect(await write('framecrc',false)).toBe(`#software: Lavf63.1.102\n${header}0,          0,          0,        1,        3, 0x${adler(Uint8Array.of(1,2,3)).toString(16).padStart(8,'0')}\n1,         -3,         -3,        2,        4, 0x00000000, F=0x3\n`);
  const md5=(data:Uint8Array)=>createHash('md5').update(data).digest('hex');
  expect(await write('framemd5',true)).toBe(`#format: frame checksums\n#version: 2\n#hash: MD5\n${header}#stream#, dts,        pts, duration,     size, hash\n0,          0,          0,        1,        3, ${md5(Uint8Array.of(1,2,3))}\n1,         -3,         -3,        2,        4, ${md5(new Uint8Array(4))}\n`);
  let aborted=false;
  await expect(muxFrameHashStreams({async write(){},async commit(){},async abort(){aborted=true;}},'framecrc',streams,(async function*(){yield {...packets[0]!,streamIndex:5};})(),{maxWriteBytes:64})).rejects.toThrow(/stream/);
  expect(aborted).toBe(true);
 });
});
