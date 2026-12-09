import {describe,expect,it} from 'vitest';
import {configureVideoTrim,createVideoTrimSelector,parseVideoTrimOptions,planTimedVideoGraph,rescaleMicroseconds,VideoFilterParseError,videoOperator,supportsVideoPath,compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {parseAudioTrim} from '../../packages/avfilter/src/audio/atrim.js';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {executeTimedGraph} from '../../packages/avformat/src/actor-video/execute.js';
import type {Store} from '../../packages/avformat/src/actor-video/spool/index.js';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,EOF=-541478725;
const q=(num:bigint,den:bigint):Rational=>({num,den});
const parsed=(text:string|null)=>parseVideoTrimOptions(text);
function failure(text:string):VideoFilterParseError {try{parsed(text);}catch(error){if(error instanceof VideoFilterParseError)return error;throw error;}throw new Error('Expected a trim option failure: '+text);}
/** Decisions for a sequence of timestamps, in the link time base. */
function decide(text:string,timeBase:Rational,points:readonly (bigint|null)[]){const selector=createVideoTrimSelector(configureVideoTrim(parsed(text),timeBase));return {decisions:points.map(pts=>selector.frame(pts)),frames:selector.frames,firstPts:selector.firstPts,eof:selector.eof};}
describe('trim options',()=>{
 it('follows the Native shorthand order, aliases, overrides and av_opt_get_key_value whitespace',()=>{
  expect(parsed(null)).toEqual({});expect(parsed('')).toEqual({});
  // start, end, start_pts, end_pts, duration, start_frame, end_frame.
  expect(parsed('0.1:0.2:3:4:0.5:6:7')).toEqual({start:100000n,end:200000n,startPts:3n,endPts:4n,duration:500000n,startFrame:6n,endFrame:7n});
  expect(parsed('starti=0.1:endi=1500ms:durationi=20us')).toEqual({start:100000n,end:1500000n,duration:20n});
  expect(parsed('start=0.1:starti=0.2:start=-1')).toEqual({start:-1000000n});
  expect(parsed('start_frame=-1:end_frame=0:start_pts=-9:end_pts=+9')).toEqual({startFrame:-1n,endFrame:0n,startPts:-9n,endPts:9n});
  expect(parsed('0.1:')).toEqual({start:100000n});expect(parsed('start=0.1:')).toEqual({start:100000n});expect(parsed('0.1:0.3:')).toEqual({start:100000n,end:300000n});
  expect(parsed(' start = 0.1 : end_frame = 3 :')).toEqual({start:100000n,endFrame:3n});expect(parsed('0.1 :0.2')).toEqual({start:100000n,end:200000n});
  // av_parse_time: a leading '-' negates the whole value and strtoll reads its own sign (--1.95 is -(-1 + 0.95)).
  expect(parsed('start=- 0.1:end=--1.95')).toEqual({start:-100000n,end:50000n});
  expect(Object.isFrozen(parsed('end=1'))).toBe(true);
 });
 it('reports Native statuses for invalid options and refuses unproven values before planning',()=>{
  const cases:readonly [string,string,number,string][]=[
   ['foo=1',"Error applying option 'foo' to filter 'trim': Option not found",8,'invalid-arguments'],
   ['end_frame=-1',"Error applying option 'end_frame' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['start_frame=-2',"Error applying option 'start_frame' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['duration=-1',"Error applying option 'duration' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['duration=abc',"Error applying option 'duration' to filter 'trim': Invalid argument",234,'invalid-arguments'],
   ['start=',"Error applying option 'start' to filter 'trim': Invalid argument",234,'invalid-arguments'],
   [':1',"Error applying option 'start' to filter 'trim': Invalid argument",234,'invalid-arguments'],
   ['start_pts=',"Error applying option 'start_pts' to filter 'trim': Invalid argument",234,'invalid-arguments'],
   // av_parse_time overflow is AVERROR(ERANGE), before the trailing-text check for a strtoll overflow.
   ['start=9999999999999',"Error applying option 'start' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['end=99999999999999999999',"Error applying option 'end' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['end=99999999999999999999x',"Error applying option 'end' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['start=-9999999999999:end_frame=3',"Error applying option 'start' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['duration=9223372036854.775808',"Error applying option 'duration' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['durationi=9223372036854775808us',"Error applying option 'durationi' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['start=-9223372036854.775808',"Error applying option 'start' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['start=9999999999999:foo=1',"Error applying option 'start' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['1:2:3:4:5:6:7:8',"No option name near '8'",234,'invalid-arguments'],
   ['start=1::end=2',"No option name near ':end=2'",234,'invalid-arguments'],
   // Syntax errors win over earlier value errors, as the graph parser runs before options are applied.
   ['end_frame=-1:1',"No option name near '1'",234,'invalid-arguments'],
   // Options apply in order: the first invalid one is reported.
   ['foo=1:end_frame=-1',"Error applying option 'foo' to filter 'trim': Option not found",8,'invalid-arguments'],
   ['end_frame=-1:foo=1',"Error applying option 'end_frame' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['end_frame=-1:end_frame=5',"Error applying option 'end_frame' to filter 'trim': Result too large",222,'invalid-arguments'],
   ['start_pts=1.5','Only integer trim start_pts values are implemented',1,'unsupported-filter'],
   ['end_frame=1e3','Only integer trim end_frame values are implemented',1,'unsupported-filter'],
   ['end_pts=9007199254740993','trim end_pts beyond 2^53 is not implemented',1,'unsupported-filter'],
   ["start='1'",'Quoted or escaped trim options are not implemented',1,'unsupported-filter'],
   ['start=1\\:2','Quoted or escaped trim options are not implemented',1,'unsupported-filter'],
   ['enable=1','trim generic option enable is not implemented',1,'unsupported-filter']
  ];
  for(const [text,message,exitCode,diagnostic]of cases){expect({...failure(text)},text).toEqual({exitCode,diagnostic});expect(failure(text).message,text).toBe(message);}
 });
 it('keeps atrim messages on the shared scanner',()=>{
  expect(parseAudioTrim('atrim=0.1:0.2:3:4:0.5:6:7').selection).toEqual({start:100000n,end:200000n,startPts:3n,endPts:4n,duration:500000n,startSample:6n,endSample:7n});
  expect(()=>parseAudioTrim('atrim=start_sample=-2:1')).toThrow("No atrim option name near '1'");
  expect(()=>parseAudioTrim('atrim=start_pts=1.5')).toThrow('Only integer atrim start_pts values are implemented');
  // av_parse_time ERANGE takes atrim's range wording, not its invalid-duration wording.
  expect(()=>parseAudioTrim('atrim=start=9999999999999')).toThrow('atrim start is out of range');
  expect(()=>parseAudioTrim('atrim=end=99999999999999999999')).toThrow('atrim end is out of range');
  expect(()=>parseAudioTrim('atrim=duration=abc')).toThrow('Invalid atrim duration duration: abc');
  expect(parsed('start=9223372036854:endi=9223372036855ms')).toEqual({start:9223372036854000000n,end:9223372036855000n});
 });
});
describe('trim configuration',()=>{
 it('rescales microseconds into the link time base with av_rescale_q rounding',()=>{
  // 0.1 s, 0.02 s (a negative halfway value rounds away from zero) and 1.234567 s.
  for(const [timeBase,values]of [[q(1n,25n),[3n,-1n,31n]],[q(1n,1000n),[100n,-20n,1235n]],[q(1n,90000n),[9000n,-1800n,111111n]]] as const)
   expect([100000n,-20000n,1234567n].map(value=>rescaleMicroseconds(value,timeBase)),`${timeBase.num}/${timeBase.den}`).toEqual(values);
  expect(rescaleMicroseconds(MAX,q(1n,90000n))).toBe(830103483316929823n);expect(rescaleMicroseconds(MIN,q(1n,90000n))).toBe(-830103483316929823n);
  // A rescale that overflows int64 yields INT64_MIN, which is AV_NOPTS_VALUE and leaves the pts window unset.
  expect(rescaleMicroseconds(MAX,q(1n,2000000000n))).toBe(MIN);expect(rescaleMicroseconds(-(1n<<62n),q(1n,2000000000n))).toBe(MIN);
  expect(configureVideoTrim({start:1n<<62n,end:1n<<62n},q(1n,2000000000n))).toMatchObject({startPts:MIN,endPts:MIN});
  expect(configureVideoTrim({},q(1n,25n))).toEqual({startPts:MIN,endPts:MIN,durationTb:0n,startFrame:-1n,endFrame:MAX});
  expect(configureVideoTrim(parsed('duration=0.1'),q(1n,1000n)).durationTb).toBe(100n);expect(configureVideoTrim(parsed('duration=0.1'),q(1n,90000n)).durationTb).toBe(9000n);
 });
 it('keeps the earliest start and the latest end of time and pts options',()=>{
  expect(configureVideoTrim(parsed('start=0.1:start_pts=1:end=0.1:end_pts=5'),q(1n,25n))).toMatchObject({startPts:1n,endPts:5n});
  expect(configureVideoTrim(parsed('start=0.1:start_pts=7:end=0.4:end_pts=5'),q(1n,25n))).toMatchObject({startPts:3n,endPts:10n});
  expect(configureVideoTrim(parsed('start=0.1:start_pts=7'),q(1n,1000n))).toMatchObject({startPts:7n});
 });
});
describe('trim frame selection',()=>{
 it('counts dropped frames and keeps one contiguous section',()=>{
  expect(decide('start_frame=2:end_frame=4',q(1n,25n),[0n,1n,2n,3n,4n,5n])).toEqual({decisions:['drop','drop','keep','keep','eof','drop'],frames:5n,firstPts:2n,eof:true});
  // A start condition met by either frame number or pts.
  expect(decide('start_frame=3:start_pts=1',q(1n,25n),[0n,1n,2n]).decisions).toEqual(['drop','keep','keep']);
  expect(decide('end_frame=0',q(1n,25n),[0n,1n]).decisions).toEqual(['eof','drop']);
  expect(decide('start=0.1:end=0.2',q(1n,25n),[0n,1n,2n,3n,4n,5n,6n]).decisions).toEqual(['drop','drop','drop','keep','keep','eof','drop']);
  expect(decide('start=1',q(1n,25n),[0n,1n,2n]).decisions).toEqual(['drop','drop','drop']);
  expect(decide('start=-1',q(1n,25n),[-30n,-25n,0n]).decisions).toEqual(['drop','keep','keep']);
 });
 it('passes timestamp-less frames through pts checks and starts duration at the first timestamp',()=>{
  // AV_NOPTS frames never satisfy start_pts and never end through end_pts or duration.
  // A start_pts condition is checked on every frame, so a timestamp-less frame after the start is dropped again.
  expect(decide('start_pts=0',q(1n,25n),[null,0n,null,1n]).decisions).toEqual(['drop','keep','drop','keep']);
  expect(decide('start_frame=1',q(1n,25n),[null,null,null]).decisions).toEqual(['drop','keep','keep']);
  expect(decide('end_pts=2',q(1n,25n),[0n,null,1n,2n])).toEqual({decisions:['keep','eof','drop','drop'],frames:2n,firstPts:0n,eof:true});
  expect(decide('end_frame=9:end_pts=1',q(1n,25n),[0n,null,5n,9n]).decisions).toEqual(['keep','keep','keep','keep']);
  const duration=decide('duration=0.08',q(1n,25n),[null,4n,5n,6n,7n]);
  expect(duration).toEqual({decisions:['eof','drop','drop','drop','drop'],frames:1n,firstPts:null,eof:true});
  // first_pts is the first kept timestamp; a later timestamp-less frame cannot satisfy duration and ends the section.
  expect(decide('start_frame=1:duration=0.08',q(1n,25n),[0n,4n,5n,6n,7n])).toEqual({decisions:['drop','keep','keep','eof','drop'],frames:4n,firstPts:4n,eof:true});
  expect(decide('start_frame=1:duration=0.08',q(1n,25n),[0n,null,4n])).toEqual({decisions:['drop','eof','drop'],frames:2n,firstPts:null,eof:true});
  expect(decide('start_frame=1:duration=0.08',q(1n,25n),[0n,4n,null])).toEqual({decisions:['drop','keep','eof'],frames:3n,firstPts:4n,eof:true});
 });
});
describe('trim on the activation and timed paths',()=>{
 const shape={format:'gray',width:2,height:2},time=q(1n,25n),rate=q(25n,1n);
 const input=(n:number):VideoFrameData=>({width:2,height:2,pixelFormat:'gray',planes:[Uint8Array.of(n,n+1,n+2,n+3)],linesizes:[2],pts:{value:BigInt(n),timeBase:time},metadata:{}});
 async function actor(description:string,frames:number){
  const actors=createFrameActors(description,{maxSteps:4096,maxQueuedFrames:16,maxQueuedBytes:1<<16,maxFrameBytes:1<<12,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase:time,frameRate:rate,geometry:shape}]});
  try{for(let n=0;n<frames;n++)if(!actors.closedInputs[0])actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input(n)});if(!actors.closedInputs[0])actors.endInput(0,EOF,BigInt(frames));const pts:(bigint|null)[]=[];
   for(let attempt=0;attempt<64;attempt++){const result=await actors.readFrame(0);if(result.code!==0)return {pts,code:result.code,status:result.pts,raw:result.rawPts,closed:actors.closedInputs[0],retained:actors.retainedPayload.peakFrames};pts.push(result.event!.frame.pts?.value??null);}throw new Error('Actor output did not end');}finally{actors.dispose();}
 }
 async function timed(description:string,frames:number){
  const store=():Store<TimedVideoOutputEvent>=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,value);},async read(index){return values.get(index)!;},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
  let read=0,closed=false;const pts:(bigint|null)[]=[],ends:TimedVideoOutputEvent[]=[];
  const source=()=>({async *[Symbol.asyncIterator]():AsyncGenerator<TimedVideoOutputEvent>{try{for(let n=0;n<frames;n++){read++;yield {kind:'frame',frame:input(n),duration:1n};}yield {kind:'end',status:'eof',pts:BigInt(frames),rawPts:BigInt(frames),inputPts:null,secondaryErrors:[]};}finally{closed=true;}}});
  await executeTimedGraph(planTimedVideoGraph(description,[{geometry:shape,timeBase:time,frameRate:rate}],[null]),[source],store,{numericProfile:'darwin-arm64',maxFrameBytes:1<<12,maxStateBytes:1<<20,arithmetic:'scalar',maxEvents:64,maxSyncResidentBytes:1<<16,maxOperatorSteps:4096,async frame(_output,event){pts.push(event.frame.pts?.value??null);},async terminal(_output,event){ends.push(event);}});
  return {pts,end:ends[0],read,closed};
 }
 it('gives the output EOF with the deciding frame timestamp and closes the input',async()=>{
  expect(await actor('trim=start_frame=1:end_frame=3',8)).toMatchObject({pts:[1n,2n],code:EOF,status:3n,raw:3n,closed:true});
  // The upstream EOF passes when trim never reaches its end; the status keeps the link's current timestamp.
  expect(await actor('trim=start_frame=2',4)).toMatchObject({pts:[2n,3n],code:EOF,status:4n,raw:4n});
  // setpts rebases both frames and the EOF status that trim set.
  expect(await actor('trim=start=0.08:end=0.16,setpts=PTS-STARTPTS',8)).toMatchObject({pts:[0n,1n],code:EOF,status:2n,raw:2n});
  expect(await actor('setpts=PTS-STARTPTS,trim=start_pts=1,trim=end_frame=1',6)).toMatchObject({pts:[1n],code:EOF,status:2n,raw:2n});
  const pulled=await timed('trim=start_frame=1:end_frame=3',8);
  expect(pulled.pts).toEqual([1n,2n]);expect(pulled.end).toMatchObject({kind:'end',status:'eof',pts:3n,rawPts:3n});
  // The pull source is returned at the end decision instead of being read to its end.
  expect(pulled.read).toBeLessThan(8);expect(pulled.closed).toBe(true);
  expect((await timed('trim=start_frame=2',4)).end).toMatchObject({status:'eof',pts:4n,rawPts:4n});
  expect((await timed('hflip,trim=end=0.08,setpts=PTS-STARTPTS,scale=4:4',6)).pts).toEqual([0n,1n]);
 });
 it('runs on the actor and timed paths only, with bounded state',async()=>{
  const trim=videoOperator('trim')!;
  expect(trim.role).toBe('select');expect(trim.paths).toEqual(['actor','timed']);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('trim',path)).toBe(false);
  expect(()=>compileVideoFilterChain('trim=end_frame=1')).toThrow('Unsupported video filter');
  expect(()=>compileVideoFilterGraph('[0:v]trim=end_frame=1[o]')).toThrow('Unsupported video filter');
  expect(trim.selector!(trim.parseTimed!({name:'trim',options:'end_frame=1'}).configuration as never,time).stateBytes).toBe(32);
  // Dropped frames are released at once: interleaved delivery never holds more than the frame in flight.
  const actors=createFrameActors('trim=start_frame=150:end_frame=152',{maxSteps:4096,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<12,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase:time,frameRate:rate,geometry:shape}]});
  try{const kept:bigint[]=[];for(let n=0;n<200&&!actors.closedInputs[0];n++){actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input(n%250)});const result=await actors.readFrame(0);if(result.code===0)kept.push(result.event!.frame.pts!.value);}
   expect(kept).toEqual([150n,151n]);expect(actors.closedInputs[0]).toBe(true);expect(actors.retainedPayload.frames).toBe(0);expect(actors.retainedPayload.peakFrames).toBeLessThanOrEqual(2);}finally{actors.dispose();}
 });
});
