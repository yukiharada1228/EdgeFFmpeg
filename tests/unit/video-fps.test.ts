import {describe,expect,it} from 'vitest';
import {createFrameRateConverter,frameRateScalarBytes,parseFpsOptions,fpsClock,fpsFirstPts,videoOperator,chainOnlyVideoOperator,supportsVideoPath,planTimedVideoGraph,compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution,VideoFilterParseError,VideoFilterError} from '@edge-ffmpeg/avfilter';
import type {FpsSettings,TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {rescaleRounding,AV_ROUND_ZERO,AV_ROUND_INF,AV_ROUND_DOWN,AV_ROUND_UP,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions} from '@edge-ffmpeg/avformat';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,tb25={num:1n,den:25n},tb10={num:1n,den:10n},tb50={num:1n,den:50n};
const failure=(args:string)=>{try{parseFpsOptions(args);}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('parsed '+args);};
type Frame={readonly id:string;readonly bytes:number};
const frame=(id:string):Frame=>({id,bytes:64});
/** Pushes frames at the given input pts, ends with statusPts, and lists every output as id@pts. */
function trace(settings:Partial<Parameters<typeof createFrameRateConverter>[0]>,pts:readonly (bigint|null)[],statusPts:bigint|null){
 const converter=createFrameRateConverter<Frame>({inputTimeBase:tb25,outputTimeBase:tb10,rounding:AV_ROUND_NEAR_INF,eofAction:0,firstPts:null,...settings},{bytes:value=>value.bytes});
 const out:string[]=[];for(const [index,value]of pts.entries())for(const output of converter.push(frame('f'+index),value))out.push(`${output.frame.id}@${output.pts}`);
 const end=converter.end(statusPts);for(const output of end.frames)out.push(`${output.frame.id}@${output.pts}`);
 return {out,status:end.statusPts,statistics:converter.statistics};
}
describe('av_rescale_rnd',()=>{
 it('rounds in every AVRounding mode, mirrors negative values and passes INT64_MIN/INT64_MAX with PASS_MINMAX',()=>{
  const cases:readonly [bigint,number,bigint][]=[[-5n,AV_ROUND_ZERO,-2n],[-5n,AV_ROUND_INF,-3n],[-5n,AV_ROUND_DOWN,-3n],[-5n,AV_ROUND_UP,-2n],[-5n,AV_ROUND_NEAR_INF,-3n],[5n,AV_ROUND_DOWN,2n],[5n,AV_ROUND_UP,3n],[5n,AV_ROUND_NEAR_INF,3n],[3n,AV_ROUND_NEAR_INF,2n]];
  for(const [a,rnd,expected]of cases)expect(rescaleRounding(a,1n,2n,rnd),`${a} ${rnd}`).toBe(expected);
  expect(rescaleRounding(MIN,3n,7n,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX)).toBe(MIN);expect(rescaleRounding(MAX,3n,7n,AV_ROUND_UP|AV_ROUND_PASS_MINMAX)).toBe(MAX);
  // Invalid method 4, c <= 0 and b < 0 give INT64_MIN; overflowing quotients too.
  expect(rescaleRounding(10n,1n,2n,4)).toBe(MIN);expect(rescaleRounding(10n,1n,0n,AV_ROUND_ZERO)).toBe(MIN);expect(rescaleRounding(10n,-1n,2n,AV_ROUND_ZERO)).toBe(MIN);
  expect(rescaleRounding(MAX,2n,1n,AV_ROUND_ZERO)).toBe(MIN);
  // The 128-bit branch: exact quotients below 2^63, and upstream's result when the product's high word is not below c.
  expect(rescaleRounding(1n<<40n,(1n<<40n)+5n,(1n<<33n)+1n,AV_ROUND_ZERO)).toBe((1n<<40n)*((1n<<40n)+5n)/((1n<<33n)+1n));
  expect(rescaleRounding(1n<<40n,1n<<40n,3n,AV_ROUND_ZERO)).toBe(MIN);
  // Vectors from upstream av_rescale_rnd compiled with clang (64-bit), every valid rounding method.
  const vectors:readonly (readonly [bigint,bigint,bigint,number,bigint])[]=[[1099511627776n,1099511627776n,3n,0,-9223372036854775808n],[1099511627776n,1099511627776n,3n,1,-9223372036854775808n],[1099511627776n,1099511627776n,3n,2,-9223372036854775808n],[1099511627776n,1099511627776n,3n,3,-9223372036854775808n],[1099511627776n,1099511627776n,3n,5,-9223372036854775808n],[1099511627776n,1099511627781n,8589934593n,0,140737488339584n],[1099511627776n,1099511627781n,8589934593n,1,140737488339585n],[1099511627776n,1099511627781n,8589934593n,2,140737488339584n],[1099511627776n,1099511627781n,8589934593n,3,140737488339585n],[1099511627776n,1099511627781n,8589934593n,5,140737488339584n],[-2199023255545n,3000000001n,7n,0,-9223372036854775808n],[-2199023255545n,3000000001n,7n,1,-9223372036854775808n],[-2199023255545n,3000000001n,7n,2,-9223372036854775808n],[-2199023255545n,3000000001n,7n,3,-9223372036854775808n],[-2199023255545n,3000000001n,7n,5,-9223372036854775808n],[123456789012345n,1001000000n,90000000210000n,0,1373113839n],[123456789012345n,1001000000n,90000000210000n,1,1373113840n],[123456789012345n,1001000000n,90000000210000n,2,1373113839n],[123456789012345n,1001000000n,90000000210000n,3,1373113840n],[123456789012345n,1001000000n,90000000210000n,5,1373113839n],[9223372036854775802n,34359738368n,3n,0,-9223372036854775808n],[9223372036854775802n,34359738368n,3n,1,-9223372036854775808n],[9223372036854775802n,34359738368n,3n,2,-9223372036854775808n],[9223372036854775802n,34359738368n,3n,3,-9223372036854775808n],[9223372036854775802n,34359738368n,3n,5,-9223372036854775808n],[-5n,1n,2n,0,-2n],[-5n,1n,2n,1,-3n],[-5n,1n,2n,2,-3n],[-5n,1n,2n,3,-2n],[-5n,1n,2n,5,-3n]];
  for(const [a,b,c,rnd,expected]of vectors)expect(rescaleRounding(a,b,c,rnd),`${a} ${b} ${c} ${rnd}`).toBe(expected);
  expect(rescaleRounding(1n<<40n,1000000n,1n<<33n,AV_ROUND_UP)).toBe(((1n<<40n)*1000000n+(1n<<33n)-1n)/(1n<<33n));
 });
});
describe('fps converter',()=>{
 it('drops frames when decimating 25 to 10 fps (hand-derived vf_fps trace)',()=>{
  // Input pts 0..4 map to 0,0,1,1,2 at 1/10; EOF 5 maps to 2, which drops the last frame.
  expect(trace({},[0n,1n,2n,3n,4n],5n)).toEqual({out:['f1@0','f3@1'],status:2n,statistics:{framesIn:5,framesOut:2,dropped:3,duplicated:0}});
 });
 it('duplicates frames when converting 25 to 50 fps and ends at the EOF timestamp',()=>{
  expect(trace({outputTimeBase:tb50},[0n,1n,2n],3n)).toEqual({out:['f0@0','f0@1','f1@2','f1@3','f2@4','f2@5'],status:6n,statistics:{framesIn:3,framesOut:6,dropped:0,duplicated:3}});
 });
 it('rounds the EOF timestamp with the round option or upwards for eof_action pass',()=>{
  expect(trace({},[0n,1n,2n],3n).out).toEqual(['f1@0']);
  expect(trace({eofAction:1},[0n,1n,2n],3n)).toMatchObject({out:['f1@0','f2@1'],status:2n});
  // round=down: inputs map to 0,0,0 and EOF to 1.
  expect(trace({rounding:AV_ROUND_DOWN},[0n,1n,2n],3n)).toMatchObject({out:['f2@0'],status:1n});
 });
 it('discards initial frames without a timestamp and starts at the first timestamp',()=>{
  expect(trace({outputTimeBase:tb25},[null,null,4n,5n],6n)).toEqual({out:['f2@4','f3@5'],status:6n,statistics:{framesIn:4,framesOut:2,dropped:2,duplicated:0}});
 });
 it('applies the start_time offsets: next_pts starts at out_pts_off and inputs are shifted by in_pts_off',()=>{
  // first_pts 100000 us: in_pts_off = 3 (2.5 rounded to nearest), out_pts_off = 1; inputs 0..4 map to 0,0,1,1,1.
  expect(trace({firstPts:100000n},[0n,1n,2n,3n,4n],5n)).toEqual({out:['f4@1'],status:2n,statistics:{framesIn:5,framesOut:1,dropped:4,duplicated:0}});
 });
 it('ends an empty stream with the unset next_pts',()=>{expect(trace({},[],5n)).toMatchObject({out:[],status:null});});
 it('keeps at most two frames, accounts their bytes in stateBytes and releases every frame once',()=>{
  const released:string[]=[],converter=createFrameRateConverter<Frame>({inputTimeBase:tb25,outputTimeBase:{num:1n,den:7n},rounding:AV_ROUND_NEAR_INF,eofAction:0,firstPts:null},{bytes:value=>value.bytes,release:value=>{released.push(value.id);}});
  expect(converter.stateBytes).toBe(frameRateScalarBytes);
  for(let index=0;index<200;index++){for(const _output of converter.push(frame('f'+index),BigInt(index))){void _output;}expect(converter.retainedFrames).toBeLessThanOrEqual(1);expect(converter.stateBytes).toBe(frameRateScalarBytes+64*converter.retainedFrames);}
  for(const _output of converter.end(200n).frames){void _output;}
  expect(converter.peakRetainedFrames).toBe(2);expect(converter.retainedFrames).toBe(0);expect(converter.stateBytes).toBe(frameRateScalarBytes);
  expect(released).toEqual(Array.from({length:200},(_,index)=>'f'+index));
  const limited=createFrameRateConverter<Frame>({inputTimeBase:tb25,outputTimeBase:tb10,rounding:AV_ROUND_NEAR_INF,eofAction:0,firstPts:null},{bytes:value=>value.bytes,maxStateBytes:frameRateScalarBytes+100});
  void [...limited.push(frame("a"),0n)];expect(()=>limited.push(frame('b'),1n)).toThrow('Frame rate converter state budget exceeded');
 });
 it('stops a long duplication run on abort and refuses pushes while outputs are pending',()=>{
  const controller=new AbortController(),converter=createFrameRateConverter<Frame>({inputTimeBase:{num:1n,den:1n},outputTimeBase:{num:1n,den:1000000n},rounding:AV_ROUND_NEAR_INF,eofAction:0,firstPts:null},{signal:controller.signal});
  void [...converter.push(frame("a"),0n)];const iterator=converter.push(frame('b'),5n)[Symbol.iterator]();
  for(let index=0;index<3;index++)expect(iterator.next().value).toEqual({frame:frame('a'),pts:BigInt(index)});
  expect(()=>converter.push(frame('c'),6n)).toThrow('Frame rate converter output still pending');
  controller.abort(new Error('stop'));expect(()=>iterator.next()).toThrow('stop');
  expect(()=>converter.push(frame('c'),6n)).toThrow('stop');converter.dispose();expect(converter.retainedFrames).toBe(0);
 });
});
describe('fps options and configuration',()=>{
 const defaults:FpsSettings={fps:'25',startTime:Number.MAX_VALUE,rounding:5,eofAction:0};
 it('parses fps_options with the Native defaults, shorthand order and overrides',()=>{
  expect(parseFpsOptions(null)).toEqual(defaults);expect(parseFpsOptions('')).toEqual(defaults);
  expect(parseFpsOptions('30000/1001:0.5:down:pass')).toEqual({fps:'30000/1001',startTime:0.5,rounding:2,eofAction:1});
  expect(parseFpsOptions(' fps = 12 : round = 2.5 : round = inf : eof_action = 0.4 :')).toEqual({...defaults,fps:'12',rounding:1});
  expect(parseFpsOptions('fps=source_fps*2:start_time=none:round=min')).toEqual({...defaults,fps:'source_fps*2',startTime:0,rounding:0});
  expect(parseFpsOptions('fps=bogus')).toEqual({...defaults,fps:'bogus',failure:"Undefined constant or missing '(' in 'bogus'"});
  expect(parseFpsOptions('fps=2 * (3')).toMatchObject({failure:"Missing ')' in '(3'"});
 });
 it('keeps the Native statuses and refuses what is not implemented',()=>{
  expect(failure('foo=1')).toEqual({message:"Error applying option 'foo' to filter 'fps': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['10:round=6','round'],['10:round=all','round'],['10:eof_action=2','eof_action'],['10:start_time=inf','start_time'],['1:2:3:4','eof_action']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'fps': Result too large`,exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['10:round=bad','round'],['10:round=','round'],['10:round=__proto__','round'],['10:start_time=nan','start_time'],['10:eof_action=near','eof_action']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'fps': Invalid argument`,exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('1:2:3:4:5')).toEqual({message:"No option name near '5'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('10:enable=1')).toEqual({message:"Timeline ('enable' option) not supported with filter 'fps'",exitCode:176,diagnostic:'invalid-arguments'});
  for(const args of ['10:start_time=-1','10:start_time=1/3','10:round=up+1','sqrt(4)','2^3','25k','10:threads=2',"\\'10\\'",'/fps=x'])expect(failure(args).diagnostic,args).toBe('unsupported-filter');
 });
 it('evaluates fps in config_props with source_fps and the video rate constants, then av_d2q and av_inv_q',()=>{
  const clock=(fps:string,frameRate={num:25n,den:1n})=>fpsClock(parseFpsOptions('fps='+fps),{timeBase:{num:frameRate.den,den:frameRate.num},frameRate},'Parsed_fps_0');
  expect(clock('ntsc')).toEqual({frameRate:{num:30000n,den:1001n},timeBase:{num:1001n,den:30000n}});
  expect(clock('ntsc_film')).toEqual({frameRate:{num:24000n,den:1001n},timeBase:{num:1001n,den:24000n}});
  expect(clock('pal/2+film')).toEqual({frameRate:{num:73n,den:2n},timeBase:{num:2n,den:73n}});
  expect(clock('source_fps*2',{num:7n,den:3n})).toEqual({frameRate:{num:14n,den:3n},timeBase:{num:3n,den:14n}});
  expect(clock('0')).toEqual({frameRate:{num:0n,den:1n},timeBase:{num:1n,den:0n}});
  expect(()=>clock('0/0')).toThrow('Failed to configure output pad on Parsed_fps_0');
  expect(()=>clock('source_fps',{num:0n,den:0n})).toThrow('Failed to configure output pad on Parsed_fps_0');
  expect(()=>clock('bogus')).toThrow("Undefined constant or missing '(' in 'bogus'");
  expect(fpsFirstPts(parseFpsOptions('10:start_time=0.1'))).toBe(100000n);expect(fpsFirstPts(parseFpsOptions('10'))).toBeNull();
  expect(()=>fpsFirstPts(parseFpsOptions('10:start_time=1e13'))).toThrow('Start time 10000000000000.000000 cannot be represented in internal time base');
 });
 it('plans the converted clock downstream and reports invalid clocks with the Native encoder error',()=>{
  const source={geometry:{format:'gray',width:8,height:8},timeBase:tb25,frameRate:{num:25n,den:1n}};
  const plan=planTimedVideoGraph('fps=ntsc,hflip',[source],[null]);
  expect(plan.sinks[0]).toMatchObject({timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}});expect(plan.statefulNodes).toContain(0);
  expect(()=>planTimedVideoGraph('fps=0',[source],[null])).toThrow('The encoder timebase is not set.');
  expect(()=>planTimedVideoGraph('fps=0,fps=10',[source],[null])).toThrow('fps after a filter with an invalid output time base is not implemented');
 });
});
describe('fps registration and refusals',()=>{
 it('registers fps as a chain-only rate operator on the actor and timed paths',()=>{
  const op=videoOperator('fps')!;expect(op.role).toBe('rate');expect(op.chainOnly).toBe(true);expect(op.refusesCommands).toBe(true);expect(chainOnlyVideoOperator('fps')).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('fps',path)).toBe(false);
  for(const path of ['actor','timed'] as const)expect(supportsVideoPath('fps',path)).toBe(true);
 });
 it('rejects fps on the linear, frame-graph and replay paths',()=>{
  expect(()=>compileVideoFilterChain('fps=10')).toThrow(VideoFilterError);
  expect(()=>compileVideoFilterGraph('[0:v]fps=10[o]')).toThrow('Unsupported video filter');
  expect(()=>createReplayVideoExecution('[0:v]fps=10[o]',[{geometry:{format:'gray',width:8,height:8},timeBase:tb25,open:()=>{throw new Error('Unexpected open');}}],[null],{maxFrameBytes:1<<16,maxStateBytes:1<<16,maxResidentBytes:1<<20,maxSourceTraversals:4})).toThrow('Unsupported video filter');
 });
 it('refuses runtime commands addressed to fps on the actor command API',()=>{
  const actors=createFrameActors('fps=10',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64'});
  try{
   expect(()=>actors.sendFilterCommand('fps','fps','5')).toThrow('fps runtime commands are not implemented');
   expect(()=>actors.queueFilterCommand('Parsed_fps_0','round','up',0)).toThrow('fps runtime commands are not implemented');
   expect(()=>actors.sendEnableCommand('all','1')).toThrow('fps runtime commands are not implemented');
  }finally{actors.dispose();}
 });
 it('emits converted frames from the actors with duration 1 and releases every retained lease',async()=>{
  const actors=createFrameActors('fps=50',{maxSteps:4096,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64'});
  try{
   for(let n=0;n<3;n++)actors.send(BigInt(n),n*10);actors.end(-541478725,3n);
   const frames:{pts:bigint|null;value:number;duration:bigint}[]=[];
   for(;;){const result=await actors.read(0);if(result.code!==0){expect(result.code).toBe(-541478725);expect(result.pts).toBe(6n);break;}frames.push({pts:result.frame!.pts,value:result.frame!.value,duration:result.frame!.duration});}
   expect(frames).toEqual([0,0,10,10,20,20].map((value,index)=>({pts:BigInt(index),value,duration:1n})));
   expect(actors.clocks[0]).toEqual({timeBase:tb50,frameRate:{num:50n,den:1n}});
   expect(actors.retainedPayload.peakFrames).toBeLessThanOrEqual(4);
  }finally{actors.dispose();}
 });
 it('refuses fps on the media backend and in multi-input or split graphs before any output opens',async()=>{
  const input=new Uint8Array(64*3);let opens=0,reads=0;
  const filesystem={async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset:bigint,length:number){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(){},async commit(){},async abort(){}};}};
  const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){return structuredClone(values.get(index)!);},async discardBefore(){},async close(){values.clear();}};};
  const budget={maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000},declared=['-f','rawvideo','-pixel_format','gray','-video_size','8x8','-framerate','25','-i','/in'];
  const media=await new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget}).exec([...declared,'-vf','fps=10','-c:v','rawvideo','-f','rawvideo','/out']);
  expect(media.exitCode).toBe(1);expect(media.diagnostics.at(-1)).toEqual({code:'unsupported-filter',message:'fps is implemented only on the timed video backend with declared rawvideo input'});
  const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage,limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler:'activation'}}),budget});
  for(const graph of ['[0:v]split[a][b];[a]fps=10[x];[b]null[y]','[0:v]fps=10[a];[0:v]null[b];[a][b]hstack[x]']){
   const result=await timed.exec([...declared,'-filter_complex',graph,'-map','[x]','-c:v','rawvideo','-f','rawvideo','/out',...(graph.includes('[y]')?['-map','[y]','-c:v','rawvideo','-f','rawvideo','/other']:[])]);
   expect(result.exitCode,graph).toBe(1);expect(result.diagnostics.at(-1),graph).toEqual({code:'unsupported-filter',message:'fps in graphs with several inputs, outputs, split or join filters is not implemented'});
  }
  const unproven=await timed.exec([...declared,'-vf','fps=10:start_time=-0.5','-c:v','rawvideo','-f','rawvideo','/out']);
  expect(unproven.exitCode).toBe(1);expect(unproven.diagnostics.at(-1)).toEqual({code:'unsupported-filter',message:'Negative fps start_time values are not implemented'});
  expect([opens,reads]).toEqual([0,0]);
 });
});
