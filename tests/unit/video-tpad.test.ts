import {describe,expect,it} from 'vitest';
import {createTpadConverter,parseTpadOptions,tpadClock,tpadCounts,tpadFrameDuration,tpadNeedsDrawing,tpadUnbounded,tpadScalarBytes,videoOperator,chainOnlyVideoOperator,supportsVideoPath,planTimedVideoGraph,compileVideoFilterChain,VideoFilterParseError,VideoFilterError} from '@edge-ffmpeg/avfilter';
import type {TpadSettings,TpadOutput} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {executeTimedGraph} from '../../packages/avformat/src/actor-video/execute.js';
import type {Store} from '../../packages/avformat/src/actor-video/spool/index.js';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
const tb25={num:1n,den:25n},fr25={num:25n,den:1n},EOF=-541478725;
const failure=(args:string)=>{try{parseTpadOptions(args);}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('parsed '+args);};
type Frame={readonly id:string;readonly bytes:number};
const frame=(id:string):Frame=>({id,bytes:64});
const geometry={format:'gray',width:4,height:2};
const label=(output:TpadOutput<Frame>)=>`${output.generated?`fill${output.generated.planes[0]![0]}`:output.frame!.id}@${output.pts}/${output.duration===null?'own':output.duration}`;
/** Pushes frames at the given pts, ends with statusPts, and lists every output as id@pts/duration. */
function trace(args:string,pts:readonly bigint[],statusPts:bigint|null,clock={timeBase:tb25,frameRate:fr25},limit=1000){
 const converter=createTpadConverter<Frame>(parseTpadOptions(args),clock,{bytes:value=>value.bytes,geometry,maxFrameBytes:1<<16});
 const out:string[]=[];for(const [index,value]of pts.entries())for(const output of converter.push(frame('f'+index),value))out.push(label(output));
 const end=converter.end(statusPts);for(const output of end.frames){out.push(label(output));if(out.length>=limit)break;}
 return {out,status:out.length>=limit?undefined:end.statusPts};
}
describe('tpad options',()=>{
 const defaults:TpadSettings={start:0,stop:0,startMode:0,stopMode:0,startDuration:0n,stopDuration:0n,color:[0,0,0,255]};
 it('parses tpad_options with the Native defaults, positional order and overrides',()=>{
  expect(parseTpadOptions(null)).toEqual(defaults);expect(parseTpadOptions('')).toEqual(defaults);
  expect(parseTpadOptions('2:1:clone:1:0.5:40ms:0x102030')).toEqual({start:2,stop:1,startMode:1,stopMode:1,startDuration:500000n,stopDuration:40000n,color:[16,32,48,255]});
  expect(parseTpadOptions(' start = 2.5 : start = 3.5 : stop = all :')).toEqual({...defaults,start:4,stop:-1});
  expect(parseTpadOptions('start=default:stop=max:start_mode=0.4:color=#ff800080')).toEqual({...defaults,stop:2147483647,color:[255,128,0,128]});
  expect(parseTpadOptions('color=black@0.5')).toEqual({...defaults,color:[0,0,0,127]});
 });
 it('keeps the Native statuses and refuses what is not implemented',()=>{
  expect(failure('foo=1')).toEqual({message:"Error applying option 'foo' to filter 'tpad': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['start=-1','start'],['start=all','start'],['stop=-2','stop'],['start_mode=2','start_mode'],['stop_mode=1.6','stop_mode'],['start_duration=-1','start_duration'],['1:1:3','start_mode']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'tpad': Result too large`,exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['start=x','start'],['start=add','start'],['stop=nan','stop'],['start_mode=copy','start_mode'],['stop_duration=abc','stop_duration'],['color=0x12345','color'],['color=black@2','color']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'tpad': Invalid argument`,exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('1:2:0:0:0:0:black:9')).toEqual({message:"No option name near '9'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('start=1:enable=1')).toEqual({message:"Timeline ('enable' option) not supported with filter 'tpad'",exitCode:176,diagnostic:'invalid-arguments'});
  for(const args of ['start=1+1','threads=2',"start=\\'1\\'",'color=red','/start=x'])expect(failure(args).diagnostic,args).toBe('unsupported-filter');
 });
 it('derives needs_drawing, endless stops, counts and the padded frame duration',()=>{
  expect(tpadNeedsDrawing(parseTpadOptions('start=1'))).toBe(true);expect(tpadNeedsDrawing(parseTpadOptions('start=1:start_mode=clone:stop_duration=0.1:stop_mode=clone'))).toBe(false);
  expect(tpadNeedsDrawing(parseTpadOptions('stop_duration=0.01'))).toBe(true);expect(tpadNeedsDrawing(parseTpadOptions(''))).toBe(false);
  expect(tpadUnbounded(parseTpadOptions('stop=-1'))).toBe(true);expect(tpadUnbounded(parseTpadOptions('stop=-1:stop_duration=1'))).toBe(false);
  // av_rescale_q(duration, frame_rate, 1/AV_TIME_BASE) rounds to nearest: 0.5 s at 25 fps is 12.5 frames, 1.04 s at 7/3 fps 2.43.
  expect(tpadCounts(parseTpadOptions('start_duration=0.5:stop_duration=1.04'),fr25)).toEqual({start:13n,stop:26n});
  expect(tpadCounts(parseTpadOptions('start=4:start_duration=1.04:stop=-1'),{num:7n,den:3n})).toEqual({start:2n,stop:-1n});
  expect(tpadCounts(parseTpadOptions('start_duration=0.5'),{num:30000n,den:1001n})).toEqual({start:15n,stop:0n});
  expect(tpadFrameDuration(fr25,tb25)).toBe(1n);expect(tpadFrameDuration({num:10n,den:1n},{num:1n,den:1000n})).toBe(100n);expect(tpadFrameDuration({num:3n,den:1n},{num:1n,den:2n})).toBe(1n);
 });
 it('keeps the input clock and refuses unknown rates and counts beyond int',()=>{
  expect(tpadClock(parseTpadOptions('start=1'),{timeBase:tb25,frameRate:fr25})).toEqual({timeBase:tb25,frameRate:fr25});
  expect(()=>tpadClock(parseTpadOptions('start=1'),{timeBase:tb25,frameRate:{num:1n,den:0n}})).toThrow('tpad on a link with an unknown or invalid frame rate is not implemented');
  expect(()=>tpadClock(parseTpadOptions('start_duration=100000000'),{timeBase:tb25,frameRate:fr25})).toThrow('tpad durations beyond INT_MAX frames are not implemented');
 });
});
describe('tpad converter',()=>{
 it('emits start add frames, offsets the input by them and ends at s->pts (hand-derived vf_tpad trace)',()=>{
  expect(trace('start=2',[0n,1n,2n],3n)).toEqual({out:['fill0@0/1','fill0@1/1','f0@2/own','f1@3/own','f2@4/own'],status:3n});
 });
 it('clones the first frame, then forwards it',()=>{
  expect(trace('start=2:start_mode=clone',[0n,1n],2n)).toEqual({out:['f0@0/1','f0@1/1','f0@2/own','f1@3/own'],status:2n});
 });
 it('pads the end from the EOF timestamp with filled or cloned frames',()=>{
  expect(trace('stop=2',[0n,1n],2n)).toEqual({out:['f0@0/own','f1@1/own','fill0@2/1','fill0@3/1'],status:4n});
  expect(trace('stop=2:stop_mode=clone',[0n,1n],5n)).toEqual({out:['f0@0/own','f1@1/own','f1@5/1','f1@6/1'],status:7n});
  expect(trace('start=1:stop=1:color=0xffffff',[0n],1n)).toEqual({out:['fill255@0/1','f0@1/own','fill255@2/1'],status:3n});
 });
 it('forwards EOF at once without padding, with the input timestamp even after start frames',()=>{
  expect(trace('',[0n,1n],2n)).toEqual({out:['f0@0/own','f1@1/own'],status:2n});
  expect(trace('start=2',[0n],1n)).toEqual({out:['fill0@0/1','fill0@1/1','f0@2/own'],status:1n});
 });
 it('ends start clone at 0 and stop clone at s->pts when no frame arrives',()=>{
  expect(trace('start=2:start_mode=clone',[],0n)).toEqual({out:[],status:0n});
  expect(trace('stop=3:stop_mode=clone',[],4n)).toEqual({out:[],status:4n});
 });
 it('fails start add padding of an input without frames, which depends on the CLI activation order',()=>{
  expect(()=>trace('start=2',[],0n)).toThrow('tpad start padding of an input that ends before its first frame is not implemented');
  const converter=createTpadConverter<Frame>(parseTpadOptions('start=2'),{timeBase:tb25,frameRate:fr25},{geometry,maxFrameBytes:1<<16});
  // activate emits start frames only while the output wants one.
  expect(converter.activate({consume:()=>null,acknowledge:()=>null},false)).toEqual({kind:'not-ready'});
  expect(converter.activate({consume:()=>null,acknowledge:()=>null},true)).toMatchObject({kind:'frame',output:{pts:0n,duration:1n}});
  expect(()=>converter.activate({consume:()=>null,acknowledge:()=>({status:EOF,pts:0n})},false)).toThrow('tpad start padding of an input that ends before its first frame is not implemented');
 });
 it('runs activate with frame_wanted: requests input only when wanted',()=>{
  const converter=createTpadConverter<Frame>(parseTpadOptions('stop=1:stop_mode=clone'),{timeBase:tb25,frameRate:fr25});
  const queue=[{frame:frame('a'),pts:0n}];const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:status};let status:{status:number;pts:bigint}|null=null;
  expect(converter.activate(port,true)).toMatchObject({kind:'frame',output:{frame:{id:'a'},pts:0n,duration:null}});
  expect(converter.activate(port,false)).toEqual({kind:'not-ready'});expect(converter.activate(port,true)).toEqual({kind:'request'});
  status={status:EOF,pts:1n};
  expect(converter.activate(port,false)).toMatchObject({kind:'frame',output:{frame:{id:'a'},pts:1n,duration:1n}});
  expect(converter.activate(port,false)).toEqual({kind:'status',status:EOF,pts:2n});
 });
 it('acknowledges a non-EOF input status and ignores it, as vf_tpad.c activate does',()=>{
  // vf_tpad.c activate: under ff_inlink_acknowledge_status the only branch is `if (status == AVERROR_EOF)`; any other
  // status is neither forwarded nor flagged as eof, s->pts is unchanged, and activate carries on to the start, consume
  // and FF_FILTER_FORWARD_WANTED branches. ff_inlink_acknowledge_status keeps returning status_out on later calls.
  const error={status:-5,pts:3n},stop=createTpadConverter<Frame>(parseTpadOptions('stop=1:stop_mode=clone'),{timeBase:tb25,frameRate:fr25});
  const queue=[{frame:frame('a'),pts:0n}],port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:error};
  expect(stop.activate(port,true)).toMatchObject({kind:'frame',output:{frame:{id:'a'},pts:0n,duration:null}});
  // No stop clone and no status: FF_FILTER_FORWARD_WANTED requests input while wanted, else FFERROR_NOT_READY.
  expect(stop.activate(port,true)).toEqual({kind:'request'});expect(stop.activate(port,false)).toEqual({kind:'not-ready'});
  expect(stop.activate(port,true)).toEqual({kind:'request'});expect(stop.retainedFrames).toBe(1);
  // Start add frames still follow ff_outlink_frame_wanted and stamp s->pts from 0, which the status did not advance.
  const start=createTpadConverter<Frame>(parseTpadOptions('start=2:stop=3'),{timeBase:tb25,frameRate:fr25},{geometry,maxFrameBytes:1<<16});
  const failed={consume:()=>null,acknowledge:()=>error};
  expect(start.activate(failed,false)).toEqual({kind:'not-ready'});
  expect(start.activate(failed,true)).toMatchObject({kind:'frame',output:{pts:0n,duration:1n}});
  expect(start.activate(failed,true)).toMatchObject({kind:'frame',output:{pts:1n,duration:1n}});
  expect(start.activate(failed,true)).toEqual({kind:'request'});
  expect(stop.ignoresInputErrors).toBe(true);
 });
 it('bounds an endless stop to two retained frames and yields lazily until the consumer stops',()=>{
  const released:string[]=[],converter=createTpadConverter<Frame>(parseTpadOptions('stop=-1:stop_mode=clone'),{timeBase:tb25,frameRate:fr25},{bytes:value=>value.bytes,release:value=>{released.push(value.id);}});
  for(let index=0;index<100;index++){for(const _output of converter.push(frame('f'+index),BigInt(index))){void _output;}expect(converter.retainedFrames).toBe(1);expect(converter.stateBytes).toBe(tpadScalarBytes+64);}
  let count=0;const end=converter.end(100n);
  for(const output of end.frames){expect(output.frame!.id).toBe('f99');expect(output.pts).toBe(BigInt(100+count));if(++count===1000)break;}
  expect(converter.peakRetainedFrames).toBeLessThanOrEqual(2);expect(converter.retainedFrames).toBe(1);
  expect(released).toEqual(Array.from({length:99},(_,index)=>'f'+index));
  converter.dispose();expect(released.at(-1)).toBe('f99');expect(converter.retainedFrames).toBe(0);expect(converter.stateBytes).toBe(tpadScalarBytes);
  const limited=createTpadConverter<Frame>(parseTpadOptions('stop=1:stop_mode=clone'),{timeBase:tb25,frameRate:fr25},{bytes:value=>value.bytes,maxStateBytes:tpadScalarBytes+100});
  void [...limited.push(frame('a'),0n)];expect(()=>[...limited.push(frame('b'),1n)]).toThrow('tpad converter state budget exceeded');
 });
 it('fills generated frames with ff_draw_color of the negotiated format',()=>{
  // Bytes of the pinned Native build for tpad=start=1:color=0x4080c0 on a 4x2 yuv420p link.
  const converter=createTpadConverter<Frame>(parseTpadOptions('start=1:color=0x4080c0'),{timeBase:tb25,frameRate:fr25},{geometry:{format:'yuv420p',width:4,height:2},maxFrameBytes:1<<16});
  const [output]=[...converter.push(frame('a'),0n)];
  expect(output!.generated!.planes.map(plane=>[...plane])).toEqual([[116,116,116,116,116,116,116,116],[166,166],[95,95]]);
 });
});
describe('tpad registration and refusals',()=>{
 it('registers tpad as a chain-only rate operator on the actor and timed paths',()=>{
  const op=videoOperator('tpad')!;expect(op.role).toBe('rate');expect(op.chainOnly).toBe(true);expect(op.refusesCommands).toBe(true);expect(chainOnlyVideoOperator('tpad')).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('tpad',path)).toBe(false);
  for(const path of ['actor','timed'] as const)expect(supportsVideoPath('tpad',path)).toBe(true);
  expect(()=>compileVideoFilterChain('tpad=start=1')).toThrow(VideoFilterError);
 });
 it('negotiates ff_draw formats only when drawing and refuses uncertified ones before output',()=>{
  const source=(format:string)=>({geometry:{format,width:8,height:8},timeBase:tb25,frameRate:fr25});
  expect(planTimedVideoGraph('tpad=stop=1',[source('rgba')],[null]).sinks[0]).toMatchObject({format:'rgba',timeBase:tb25,frameRate:fr25});
  expect(planTimedVideoGraph('tpad=stop=1:stop_mode=clone',[source('gbrp')],[null]).sinks[0]).toMatchObject({format:'gbrp'});
  expect(()=>planTimedVideoGraph('format=gbrp,tpad=start=1',[source('gray')],[null])).toThrow('tpad add mode in pixel format gbrp is not implemented');
  expect(()=>planTimedVideoGraph('setpts=PTS:strip_fps=1,tpad=start=1',[source('gray')],[null])).toThrow('tpad on a link with an unknown or invalid frame rate is not implemented');
 });
 it('refuses runtime commands addressed to tpad on the actor command API',()=>{
  const actors=createFrameActors('tpad=start=1',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64'});
  try{
   expect(()=>actors.sendFilterCommand('tpad','start','5')).toThrow('tpad runtime commands are not implemented');
   expect(()=>actors.sendEnableCommand('all','1')).toThrow('tpad runtime commands are not implemented');
  }finally{actors.dispose();}
 });
 it('passes an input error through without stop padding on the actor and timed paths',async()=>{
  // vf_tpad.c ignores a non-EOF input status: no stop add or clone frame is generated and the error is not turned into
  // an EOF flush. The actor output therefore never receives a status (the job fails on the source error, which the
  // executors observe separately); the timed path passes the error end through.
  const actors=createFrameActors('tpad=stop=2:stop_mode=clone',{maxSteps:4096,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64'});
  try{
   for(let n=0;n<2;n++)actors.send(BigInt(n),n*10);actors.end(-5,2n);
   const values:number[]=[];for(let n=0;n<2;n++){const result=await actors.read(0);expect(result.code).toBe(0);values.push(result.frame!.value);}
   expect(values).toEqual([0,10]);
   // No status reaches the sink: the request finds no source (FF_FILTER_FORWARD_WANTED after the status) and the read stalls.
   await expect(actors.read(0)).rejects.toThrow('Actor sink request budget exceeded');
  }finally{actors.dispose();}
  const shape={format:'gray',width:2,height:2},error=new Error('input failed');
  const store=():Store<TimedVideoOutputEvent>=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,value);},async read(index){return values.get(index)!;},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
  const input=(n:number)=>({width:2,height:2,pixelFormat:'gray',planes:[Uint8Array.of(n,n,n,n)],linesizes:[2],pts:{value:BigInt(n),timeBase:tb25},metadata:{}});
  for(const args of ['stop=2:stop_mode=clone','stop=2','start=1:stop=-1']){
   const pts:(bigint|null)[]=[],ends:TimedVideoOutputEvent[]=[];
   const source=()=>({async *[Symbol.asyncIterator]():AsyncGenerator<TimedVideoOutputEvent>{for(let n=0;n<2;n++)yield {kind:'frame',frame:input(n),duration:1n};yield {kind:'end',status:'error',error,pts:2n,rawPts:2n,inputPts:null,secondaryErrors:[]};}});
   await executeTimedGraph(planTimedVideoGraph('tpad='+args,[{geometry:shape,timeBase:tb25,frameRate:fr25}],[null]),[source],store,{numericProfile:'darwin-arm64',maxFrameBytes:1<<12,maxStateBytes:1<<20,arithmetic:'scalar',maxEvents:64,maxSyncResidentBytes:1<<16,maxOperatorSteps:4096,async frame(_output,event){pts.push(event.frame.pts?.value??null);},async terminal(_output,event){ends.push(event);}}).catch(()=>undefined);
   expect(pts).toEqual(args.startsWith('start=1')?[0n,1n,2n]:[0n,1n]);expect(ends).toHaveLength(1);expect(ends[0]).toMatchObject({kind:'end',status:'error',error});
  }
 });
 it('emits an endless clone stop from the actors until the reader stops, with bounded retention',async()=>{
  const actors=createFrameActors('tpad=start=1:start_mode=clone:stop=-1:stop_mode=clone',{maxSteps:1<<16,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64'});
  try{
   for(let n=0;n<2;n++)actors.send(BigInt(n),n*10);actors.end(EOF,2n);
   const frames:{pts:bigint|null;value:number;duration:bigint}[]=[];
   while(frames.length<200){const result=await actors.read(0);expect(result.code).toBe(0);frames.push({pts:result.frame!.pts,value:result.frame!.value,duration:result.frame!.duration});}
   expect(frames.slice(0,5)).toEqual([{pts:0n,value:0,duration:1n},{pts:1n,value:0,duration:1n},{pts:2n,value:10,duration:1n},{pts:3n,value:10,duration:1n},{pts:4n,value:10,duration:1n}]);
   expect(frames.at(-1)).toEqual({pts:199n,value:10,duration:1n});
   expect(actors.retainedPayload.peakFrames).toBeLessThanOrEqual(4);
  }finally{actors.dispose();}
 });
});
