import {describe,expect,it} from 'vitest';
import {createReverseConverter,createLoopConverter,parseReverseOptions,parseVideoLoopOptions,loopTimePts,loopUnbounded,reverseClock,loopClock,videoOperator,chainOnlyVideoOperator,supportsVideoPath,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {LoopSettings,VideoRateOutput,BufferedRateConverter} from '@edge-ffmpeg/avfilter';
const tb={num:1n,den:10n},fr={num:10n,den:1n},EOF=-541478725,NOPTS=-(1n<<63n),INT64_MAX=(1n<<63n)-1n;
type Frame={readonly id:string;readonly duration:bigint;readonly bytes:number};
const frame=(id:string,duration=1n,bytes=64):Frame=>({id,duration,bytes});
const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('no failure');};
const label=(output:VideoRateOutput<Frame>)=>`${output.frame!.id}@${output.pts}/${output.duration===null||output.duration===undefined?'own':output.duration}`;
/** Pushes frames (pts, duration), ends with statusPts, and lists every output as id@pts/duration plus the status timestamp. */
function drive(converter:BufferedRateConverter<Frame>,frames:readonly (readonly [bigint,bigint])[],statusPts:bigint|null){
 const out:string[]=[];for(const [index,[pts,duration]]of frames.entries())for(const output of converter.push(frame('f'+index,duration),pts))out.push(label(output));
 const end=converter.end(statusPts);for(const output of end.frames)out.push(label(output));
 return {out,status:end.statusPts};
}
const options={bytes:(value:Frame)=>value.bytes,duration:(value:Frame)=>value.duration};
/** Independent restatement of f_reverse.c: frames come out last first, each stamped with the pts and duration of the frame at the same
 * position from the start; the status is the EOF timestamp, else the last frame pts. */
function naiveReverse(frames:readonly (readonly [bigint,bigint])[],statusPts:bigint|null){
 const out=frames.map((_,k)=>`f${frames.length-1-k}@${frames[k]![0]}/${frames[k]![1]}`);
 return {out,status:statusPts??frames.at(-1)?.[0]??null};
}
/** Independent restatement of f_loop.c over a finite input: from the start frame (frame_count_out counts the frame itself) or the
 * time threshold, frames are stored while fewer than size are held; a full store replays loop times, each pass shifting the pts by
 * the summed durations (one frame at the link rate for a zero duration); an early EOF replays what is stored; later frames move by
 * the replayed span. The status is the EOF pts plus the final offset. */
function naiveLoop(settings:LoopSettings,frames:readonly (readonly [bigint,bigint])[],statusPts:bigint|null){
 const out:string[]=[],stored:number[]=[],timeCut=settings.time===INT64_MAX?null:loopTimePts(settings.time,tb);
 let loops=settings.loop,offset=0n,span=0n;
 const replay=()=>{while(loops!==0&&stored.length>0){for(const index of stored)out.push(`f${index}@${frames[index]![0]+offset}/own`);offset+=span;if(loops>0)loops--;}};
 for(const [index,[pts,duration]]of frames.entries()){
  const starts=settings.start>=0n&&BigInt(index+1)>=settings.start||timeCut!==null&&pts>=timeCut;
  if(starts&&settings.size>0&&loops!==0&&stored.length<settings.size){
   stored.push(index);span+=duration===0n?1n:duration;offset=span;out.push(`f${index}@${pts}/own`);
   if(stored.length===settings.size)replay();
  }else out.push(`f${index}@${pts+offset-span}/own`);
 }
 if(loops!==0&&settings.size>0)replay();
 const last=statusPts??frames.at(-1)?.[0]??null;
 return {out,status:last===null?null:last+offset};
}
const loopDefaults:LoopSettings={loop:0,size:0,start:0n,time:INT64_MAX};
describe('reverse and loop options',()=>{
 it('parses reverse (no private options) with the Native statuses',()=>{
  expect(parseReverseOptions(null)).toEqual({name:'reverse'});expect(parseReverseOptions('')).toEqual({name:'reverse'});
  expect(failure(()=>parseReverseOptions('1'))).toEqual({message:"No option name near '1'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseReverseOptions(':'))).toEqual({message:"No option name near ':'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseReverseOptions('foo=1'))).toEqual({message:"Error applying option 'foo' to filter 'reverse': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseReverseOptions('enable=1'))).toEqual({message:"Timeline ('enable' option) not supported with filter 'reverse'",exitCode:176,diagnostic:'invalid-arguments'});
  for(const args of ['threads=2',"enable=\\'1\\'",'/threads=x'])expect(failure(()=>parseReverseOptions(args)).diagnostic,args).toBe('unsupported-filter');
 });
 it('parses loop_options in AVOption order with set_string_number rounding, constants and overrides',()=>{
  expect(parseVideoLoopOptions(null)).toEqual(loopDefaults);expect(parseVideoLoopOptions('')).toEqual(loopDefaults);
  expect(parseVideoLoopOptions('2:3:1:0.2')).toEqual({loop:2,size:3,start:1n,time:200000n});
  expect(parseVideoLoopOptions(' loop = 2.5 : loop = 3.5 : size = 1.5 :')).toEqual({...loopDefaults,loop:4,size:2});
  expect(parseVideoLoopOptions('loop=all:size=max:start=max')).toEqual({loop:-1,size:32767,start:INT64_MAX,time:INT64_MAX});
  expect(parseVideoLoopOptions('loop=default:size=none:start=min:time=-1')).toEqual({loop:0,size:0,start:-1n,time:-1000000n});
  expect(parseVideoLoopOptions('start=1e1:time=40ms')).toEqual({...loopDefaults,start:10n,time:40000n});
 });
 it('keeps the Native loop statuses and refuses what is not implemented',()=>{
  for(const [args,name] of [['loop=-2','loop'],['loop=2147483648','loop'],['size=32768','size'],['size=-1','size'],['size=inf','size'],['start=-2','start'],['start=1e19','start'],['time=99999999999999','time']] as const)expect(failure(()=>parseVideoLoopOptions(args))).toEqual({message:`Error applying option '${name}' to filter 'loop': Result too large`,exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['loop=x','loop'],['size=','size'],['start=nan','start'],['time=abc','time'],['time=','time']] as const)expect(failure(()=>parseVideoLoopOptions(args))).toEqual({message:`Error applying option '${name}' to filter 'loop': Invalid argument`,exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseVideoLoopOptions('foo=1'))).toEqual({message:"Error applying option 'foo' to filter 'loop': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseVideoLoopOptions('1:2:3:4:5'))).toEqual({message:"No option name near '5'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseVideoLoopOptions('loop=1:enable=1'))).toEqual({message:"Timeline ('enable' option) not supported with filter 'loop'",exitCode:176,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseVideoLoopOptions('enable=1:size=-5')).exitCode).toBe(222);
  for(const args of ['size=1+1','loop=2k','threads=2',"loop=\\'1\\'",'/loop=x'])expect(failure(()=>parseVideoLoopOptions(args)).diagnostic,args).toBe('unsupported-filter');
 });
 it('registers both as chain-only rate operators on the actor and timed paths',()=>{
  for(const name of ['reverse','loop']){
   const op=videoOperator(name)!;expect(op.role,name).toBe('rate');expect(chainOnlyVideoOperator(name)).toBe(true);expect(op.refusesCommands).toBe(true);
   for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath(name,path)).toBe(false);
   for(const path of ['actor','timed'] as const)expect(supportsVideoPath(name,path)).toBe(true);
  }
  expect(videoOperator('reverse')!.buffersInput?.({name:'reverse'} as never)).toBe(true);expect(videoOperator('loop')!.unboundedOption).toBe('loop=-1');
  expect(loopUnbounded({...loopDefaults,loop:-1,size:1})).toBe(true);expect(loopUnbounded({...loopDefaults,loop:-1,size:0})).toBe(false);expect(loopUnbounded({...loopDefaults,loop:5,size:3})).toBe(false);
  expect(reverseClock({timeBase:tb,frameRate:{num:0n,den:1n}})).toEqual({timeBase:tb,frameRate:{num:0n,den:1n}});expect(loopClock({timeBase:tb,frameRate:fr})).toEqual({timeBase:tb,frameRate:fr});
  expect(()=>reverseClock({timeBase:{num:0n,den:1n},frameRate:fr})).toThrow('reverse on a link with an invalid time base is not implemented');
  // update_time: av_rescale_q(time, AV_TIME_BASE_Q, tb), rounding to nearest with halves away from zero.
  expect(loopTimePts(250000n,tb)).toBe(3n);expect(loopTimePts(-250000n,tb)).toBe(-3n);expect(loopTimePts(INT64_MAX,tb)).toBe(NOPTS);
 });
});
describe('reverse converter',()=>{
 const cases:readonly (readonly [readonly (readonly [bigint,bigint])[],bigint|null])[]=[
  [[],null],[[],5n],[[[0n,1n]],1n],[[[0n,1n],[1n,1n],[2n,1n]],3n],[[[0n,3n],[3n,1n],[4n,2n],[9n,5n]],null],[[[7n,1n],[2n,4n],[5n,0n]],6n],[[[NOPTS,1n],[4n,1n]],null]
 ];
 it('matches the independent f_reverse.c restatement',()=>{
  for(const [frames,status]of cases){
   const actual=drive(createReverseConverter<Frame>(options),frames,status),expected=naiveReverse(frames,status);
   expect(actual,JSON.stringify(frames,(_,value)=>typeof value==='bigint'?String(value):value)).toEqual(expected);
  }
 });
 it('emits the first frame at the input status and later ones only while the output wants a frame (default activate)',()=>{
  const converter=createReverseConverter<Frame>(options),queue=[{frame:frame('a'),pts:0n},{frame:frame('b'),pts:1n}];let status:{status:number;pts:bigint|null}|null=null;
  const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:status};
  expect(converter.activate(port,false)).toEqual({kind:'not-ready'});expect(converter.retainedFrames).toBe(2);
  expect(converter.activate(port,true)).toEqual({kind:'request'});
  status={status:EOF,pts:2n};
  const first=converter.activate(port,false);expect(first.kind==='frame'&&label(first.output)).toBe('b@0/1');
  expect(converter.activate(port,false)).toEqual({kind:'not-ready'});
  const second=converter.activate(port,true);expect(second.kind==='frame'&&label(second.output)).toBe('a@1/1');
  expect(converter.activate(port,true)).toEqual({kind:'status',status:EOF,pts:2n});
 });
 it('forwards a non-EOF input status without flushing',()=>{
  const converter=createReverseConverter<Frame>(options),queue=[{frame:frame('a'),pts:0n}];
  expect(converter.activate({consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:{status:-5,pts:null}},true)).toEqual({kind:'status',status:-5,pts:0n});
  expect(converter.ignoresInputErrors).toBe(true);
 });
 it('accounts every held frame, refuses the one beyond the state budget and releases everything once',()=>{
  const released:string[]=[],converter=createReverseConverter<Frame>({...options,release:value=>released.push(value.id),maxStateBytes:32+3*(64+24)});
  for(const id of ['a','b','c'])expect([...converter.push(frame(id),0n)]).toEqual([]);
  expect(converter.stateBytes).toBe(32+3*88);expect(converter.retainedFrames).toBe(3);
  expect(failure(()=>[...converter.push(frame('d'),0n)])).toEqual({message:`reverse buffering 4 frames exceeds the ${32+3*88}-byte state budget`,exitCode:1,diagnostic:'resource-budget'});
  expect(released).toEqual(['d']);converter.dispose();expect(released.sort()).toEqual(['a','b','c','d']);converter.dispose();expect(released.length).toBe(4);
  expect(()=>createReverseConverter<Frame>({bytes:value=>value.bytes})).toThrow('reverse converter needs the frame duration accessor');
 });
});
describe('loop converter',()=>{
 const inputs:readonly (readonly [readonly (readonly [bigint,bigint])[],bigint|null])[]=[
  [[],null],[[[0n,1n]],1n],[[[0n,1n],[1n,1n],[2n,1n],[3n,1n],[4n,1n],[5n,1n]],6n],[[[0n,3n],[3n,3n],[6n,3n],[9n,3n]],12n],[[[0n,1n],[1n,0n],[2n,2n],[4n,1n]],null],[[[10n,1n],[5n,1n],[20n,1n]],21n]
 ];
 const settings:readonly LoopSettings[]=[
  loopDefaults,{...loopDefaults,loop:1,size:1},{...loopDefaults,loop:2,size:2,start:1n},{...loopDefaults,loop:2,size:3},{...loopDefaults,loop:3,size:9},{...loopDefaults,loop:1,size:2,start:4n},
  {...loopDefaults,loop:1,size:2,start:-1n,time:250000n},{...loopDefaults,loop:2,size:1,start:-1n,time:0n},{...loopDefaults,loop:0,size:3},{...loopDefaults,loop:1,size:2,start:20n},{...loopDefaults,loop:1,size:32767},{...loopDefaults,loop:-1,size:0}
 ];
 it('matches the independent f_loop.c restatement on finite loops',()=>{
  for(const setting of settings)for(const [frames,status]of inputs){
   const actual=drive(createLoopConverter<Frame>(setting,{timeBase:tb,frameRate:fr},options),frames,status),expected=naiveLoop(setting,frames,status);
   expect(actual,JSON.stringify({setting,frames},(_,value)=>typeof value==='bigint'?String(value):value)).toEqual(expected);
  }
 });
 it('loops without end lazily under loop=-1',()=>{
  const converter=createLoopConverter<Frame>({...loopDefaults,loop:-1,size:2},{timeBase:tb,frameRate:fr},options),out:string[]=[];
  for(const output of converter.push(frame('a'),0n))out.push(label(output));
  const iterator=converter.push(frame('b'),1n)[Symbol.iterator]();for(let n=0;n<7;n++)out.push(label(iterator.next().value!));
  expect(out).toEqual(['a@0/own','b@1/own','a@2/own','b@3/own','a@4/own','b@5/own','a@6/own','b@7/own']);
  converter.dispose();
 });
 it('replays without consuming input while loops remain, ignores a non-EOF status and refuses durations it cannot derive',()=>{
  const converter=createLoopConverter<Frame>({...loopDefaults,loop:1,size:1},{timeBase:tb,frameRate:fr},options),queue=[{frame:frame('a'),pts:0n},{frame:frame('b'),pts:1n}];
  const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:{status:-5,pts:null}};
  const labels=[converter.activate(port,false),converter.activate(port,false),converter.activate(port,false)].map(next=>next.kind==='frame'?label(next.output):next.kind);
  expect(labels).toEqual(['a@0/own','a@1/own','b@2/own']);
  expect(converter.activate(port,true)).toEqual({kind:'request'});expect(converter.activate(port,false)).toEqual({kind:'not-ready'});
  const unknown=createLoopConverter<Frame>({...loopDefaults,loop:1,size:2},{timeBase:tb,frameRate:{num:0n,den:1n}},options);
  expect(failure(()=>[...unknown.push(frame('z',0n),0n)])).toEqual({message:'loop of frames without a duration on a link with an unknown frame rate is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
  // One frame at 10 fps in a 1/1000 time base is 100 ticks.
  expect(drive(createLoopConverter<Frame>({...loopDefaults,loop:1,size:1},{timeBase:{num:1n,den:1000n},frameRate:fr},options),[[0n,0n]],null)).toEqual({out:['f0@0/own','f0@100/own'],status:200n});
 });
 it('holds at most size frames against the state budget and releases each once',()=>{
  const released:string[]=[],converter=createLoopConverter<Frame>({...loopDefaults,loop:2,size:3},{timeBase:tb,frameRate:fr},{...options,release:value=>released.push(value.id),maxStateBytes:96+2*72});
  expect([...converter.push(frame('a'),0n),...converter.push(frame('b'),1n)].map(label)).toEqual(['a@0/own','b@1/own']);
  expect(failure(()=>[...converter.push(frame('c'),2n)])).toEqual({message:`loop buffering 3 frames exceeds the ${96+2*72}-byte state budget`,exitCode:1,diagnostic:'resource-budget'});
  converter.dispose();expect(released.sort()).toEqual(['a','b','c']);
  const done:string[]=[],finished=createLoopConverter<Frame>({...loopDefaults,loop:1,size:2},{timeBase:tb,frameRate:fr},{...options,release:value=>done.push(value.id)});
  drive(finished,[[0n,1n],[1n,1n],[2n,1n]],3n);expect(done.sort()).toEqual(['f0','f1','f2']);expect(finished.retainedFrames).toBe(0);finished.dispose();expect(done.length).toBe(3);
 });
});
