import {describe,expect,it} from 'vitest';
import {createVideoSelectSelector,intraFrameInfo,parseVideoSelectOptions,planTimedVideoGraph,selectStateBytes,selectVariables,VideoFilterParseError,videoOperator,supportsVideoPath,compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent,VideoFrameInfo} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {executeTimedGraph} from '../../packages/avformat/src/actor-video/execute.js';
import type {Store} from '../../packages/avformat/src/actor-video/spool/index.js';
const EOF=-541478725,MIN=-(1n<<63n);
const q=(num:bigint,den:bigint):Rational=>({num,den});
const info:VideoFrameInfo=intraFrameInfo({width:8,height:6});
function failure(text:string):VideoFilterParseError {try{parseVideoSelectOptions(text);}catch(error){if(error instanceof VideoFilterParseError)return error;throw error;}throw new Error('Expected a select option failure: '+text);}
/** Decisions and the selector's var_values for a sequence of timestamps. */
function decide(expression:string,timeBase:Rational,points:readonly (bigint|null)[],frame:VideoFrameInfo=info){
 const selector=createVideoSelectSelector(expression,timeBase,'darwin-arm64');
 return {decisions:points.map(pts=>selector.frame(pts,frame)),values:Object.fromEntries(selectVariables.map((name,index)=>[name,selector.values[index]]))};
}
describe('select options',()=>{
 it('follows the Native shorthand order, aliases, overrides, whitespace and trailing separators',()=>{
  expect(parseVideoSelectOptions(null)).toEqual({expression:'1',outputs:1});expect(parseVideoSelectOptions('')).toEqual({expression:'1',outputs:1});
  expect(parseVideoSelectOptions('lt(n,2):1')).toEqual({expression:'lt(n,2)',outputs:1});
  expect(parseVideoSelectOptions('e=0:expr=1:e=lt(n,3)')).toEqual({expression:'lt(n,3)',outputs:1});
  expect(parseVideoSelectOptions('n=1:outputs=1:expr=key')).toEqual({expression:'key',outputs:1});
  expect(parseVideoSelectOptions(' expr = lt(n,2) : n = 1 :')).toEqual({expression:'lt(n,2)',outputs:1});
  expect(parseVideoSelectOptions('lt(n,2):')).toEqual({expression:'lt(n,2)',outputs:1});
  // AV_OPT_TYPE_INT: the double is range checked, then rounded with llrint.
  expect(parseVideoSelectOptions('1:1.4').outputs).toBe(1);expect(parseVideoSelectOptions('n=1e0').outputs).toBe(1);expect(parseVideoSelectOptions('n=1.5:n=1').outputs).toBe(1);
  // The option parser removes the second quoting level: escaped commas and quoted values reach the expression unescaped.
  expect(parseVideoSelectOptions('not(mod(n\\,10))').expression).toBe('not(mod(n,10))');
  expect(parseVideoSelectOptions("e='between(n,2,5)':n=1").expression).toBe('between(n,2,5)');
  expect(Object.isFrozen(parseVideoSelectOptions('1'))).toBe(true);
 });
 it('reports Native statuses and messages for invalid options and expressions',()=>{
  // Messages and statuses captured from the pinned build (tests/differential/select.test.ts compares them).
  const cases:readonly [string,string,number][]=[
   ['foo=1',"Error applying option 'foo' to filter 'select': Option not found",8],
   ['1:foo=1',"Error applying option 'foo' to filter 'select': Option not found",8],
   ['n=0',"Error applying option 'n' to filter 'select': Result too large",222],
   ['outputs=2147483648',"Error applying option 'outputs' to filter 'select': Result too large",222],
   ['n=0.6',"Error applying option 'n' to filter 'select': Result too large",222],
   ['n=1e999',"Error applying option 'n' to filter 'select': Result too large",222],
   ['n=-1',"Error applying option 'n' to filter 'select': Result too large",222],
   // set_string_number's option constants none (0) and all (~0) are out of range, not parse failures.
   ['n=none',"Error applying option 'n' to filter 'select': Result too large",222],
   ['outputs=all',"Error applying option 'outputs' to filter 'select': Result too large",222],
   // filter_opt_apply retries '/'-prefixed keys without the '/' only; unknown names stay Option not found.
   ['/foo=1',"Error applying option '/foo' to filter 'select': Option not found",8],
   ['//e=x',"Error applying option '//e' to filter 'select': Option not found",8],
   ['n=abc',"Error applying option 'n' to filter 'select': Invalid argument",234],
   ['n=',"Error applying option 'n' to filter 'select': Invalid argument",234],
   ['1:1:1',"No option name near '1'",234],
   ['e=1::n=1',"No option name near ':n=1'",234],
   ['foo(',"Error while parsing expression 'foo('",234],
   ['e=',"Error while parsing expression ''",234],
   [':1',"Error while parsing expression ''",234],
   ['unknownvar',"Error while parsing expression 'unknownvar'",234],
   ['eq(n,1',"Error while parsing expression 'eq(n,1'",234],
   // init parses the expression before strstr(expr, "scene"); option errors come before init.
   ['scene+foo(',"Error while parsing expression 'scene+foo('",234],
   ['e=foo(:n=0',"Error applying option 'n' to filter 'select': Result too large",222],
   ['n=0:foo=1',"Error applying option 'n' to filter 'select': Result too large",222],
   ['foo=1:n=0',"Error applying option 'foo' to filter 'select': Option not found",8],
   // Syntax errors win over value errors.
   ['n=0:1',"No option name near '1'",234]
  ];
  for(const [text,message,exitCode]of cases){const error=failure(text);expect({...error},text).toEqual({exitCode,diagnostic:'invalid-arguments'});expect(error.message,text).toBe(message);}
 });
 it('refuses scene detection, concat demuxer selection, several outputs and generic options',()=>{
  const cases:readonly [string,string][]=[
   ['scene','select scene detection is not implemented'],['gt(scene,0.4)','select scene detection is not implemented'],
   ['isnan(concatdec_select)','select concatdec_select is not implemented'],['concatdec_select','select concatdec_select is not implemented'],
   ['e=1:n=2','select with several outputs is not implemented'],['n=1.5','select with several outputs is not implemented'],['1:3','select with several outputs is not implemented'],
   ['n=max','Only numeric select n values are implemented'],['outputs=1+1','Only numeric select outputs values are implemented'],
   ['/e=/tmp/exprfile','select option /e (loading the value from a file) is not implemented'],['1:/n=/tmp/n','select option /n (loading the value from a file) is not implemented'],
   ['/expr=x:foo=1','select option /expr (loading the value from a file) is not implemented'],['/enable=x','select option /enable (loading the value from a file) is not implemented'],
   ['enable=1','select generic option enable is not implemented'],['threads=1','select generic option threads is not implemented'],
   ['thread_type=0','select generic option thread_type is not implemented'],['extra_hw_frames=1','select generic option extra_hw_frames is not implemented'],
   ['e='+'1+'.repeat(200)+'1','select expressions longer than 256 characters are not implemented']
  ];
  for(const [text,message]of cases){const error=failure(text);expect({...error},text).toEqual({exitCode:1,diagnostic:'unsupported-filter'});expect(error.message,text).toBe(message);}
 });
});
describe('select frame selection',()=>{
 it('drops a frame when the result is zero and keeps it for NaN, negative and float-representable positive results',()=>{
  const points=[0n,1n,2n];
  expect(decide('0',q(1n,25n),points).decisions).toEqual(['drop','drop','drop']);
  expect(decide('-0',q(1n,25n),points).decisions).toEqual(['drop','drop','drop']);
  // 8e-46 rounds to the smallest float denormal, so ceilf gives 1 and select_out is 0 (pinned build: 12 of 12 frames).
  for(const expression of ['1','-1','nan','0.25','-1e-300','-1e-50','1/0','8e-46','1e-40'])expect(decide(expression,q(1n,25n),points).decisions,expression).toEqual(['keep','keep','keep']);
  expect(decide('n-1',q(1n,25n),points).decisions).toEqual(['keep','drop','keep']);
 });
 it('fails on positive results that are 0 as a float, where Native select_out is -1',()=>{
  // select_out = FFMIN(ceilf(res)-1, nb_outputs-1) is -1 and activate reads ctx->outputs[-1]: the pinned build exits 139.
  for(const expression of ['1e-50','7e-46','1e-300']){const selector=createVideoSelectSelector(expression,q(1n,25n),'darwin-arm64');expect(()=>selector.frame(0n,info),expression).toThrow('selects no output');}
  const selector=createVideoSelectSelector('n*1e-50',q(1n,25n),'darwin-arm64');
  expect(selector.frame(0n,info)).toBe('drop');expect(()=>selector.frame(1n,info)).toThrow('select result 1e-50 selects no output');
 });
 it('keeps Native bookkeeping for n, selected_n, the previous values and the start values',()=>{
  const run=decide('not(mod(n,2))',q(1n,25n),[10n,11n,12n,13n]);
  expect(run.decisions).toEqual(['keep','drop','keep','drop']);
  expect(run.values).toMatchObject({n:3,selected_n:2,prev_selected_n:2,prev_selected_pts:12,prev_selected_t:12/25,prev_pts:13,prev_t:13/25,start_pts:10,start_t:10/25,pts:13,t:13/25,TB:1/25});
  // Nothing selected: the prev_selected values stay NaN.
  const none=decide('0',q(1n,25n),[5n]);expect(none.values.selected_n).toBe(0);for(const name of ['prev_selected_n','prev_selected_pts','prev_selected_t'])expect(none.values[name],name).toBeNaN();
  expect(decide('isnan(prev_selected_t)',q(1n,25n),[0n,1n,2n]).decisions).toEqual(['keep','drop','drop']);
  expect(decide('lt(selected_n,2)',q(1n,25n),[0n,1n,2n,3n]).decisions).toEqual(['keep','keep','drop','drop']);
  expect(decide('isnan(prev_selected_pts)+gt(pts-prev_selected_pts,2)',q(1n,25n),[0n,1n,2n,3n,4n,5n,6n,7n]).decisions).toEqual(['keep','drop','drop','keep','drop','drop','keep','drop']);
  // T is the double product TS2D(pts) * av_q2d(tb).
  const ntsc=decide('1',q(1001n,30000n),[7n]);expect(ntsc.values.t).toBe(7*(1001/30000));expect(ntsc.values.TB).toBe(1001/30000);
 });
 it('treats AV_NOPTS_VALUE as NaN and sets start_pts and start_t at the first timestamp',()=>{
  const run=decide('1',q(1n,25n),[null,MIN,4n,5n]);
  expect(run.values).toMatchObject({start_pts:4,start_t:4/25,prev_pts:5,n:3,selected_n:4});
  const first=decide('isnan(pts)*isnan(t)*isnan(start_pts)',q(1n,25n),[null,3n,null]);
  expect(first.decisions).toEqual(['keep','drop','drop']);expect(first.values).toMatchObject({start_pts:3});expect(first.values.pts).toBeNaN();expect(first.values.prev_t).toBeNaN();
 });
 it('exposes the frame properties and Native constants of config_input',()=>{
  const run=decide('1',q(1n,7n),[0n]);
  expect(run.values).toMatchObject({key:1,pict_type:1,interlace_type:0,iw:8,ih:6,I:1,P:2,B:3,SI:5,SP:6,BI:7,PICT_TYPE_I:1,PICT_TYPE_P:2,PICT_TYPE_B:3,PICT_TYPE_SI:5,PICT_TYPE_SP:6,PICT_TYPE_BI:7,PROGRESSIVE:0,TOPFIRST:1,BOTTOMFIRST:2});
  // config_input never assigns VAR_S or VAR_PICT_TYPE_S.
  expect(run.values).toMatchObject({S:0,PICT_TYPE_S:0});
  for(const name of ['scene','concatdec_select','view','sample_rate','samples_n','consumed_samples_n'])expect(run.values[name],name).toBeNaN();
  expect(decide('eq(pict_type,I)*key*eq(pict_type,PICT_TYPE_I)',q(1n,25n),[0n]).decisions).toEqual(['keep']);
  expect(decide('eq(interlace_type,BOTTOMFIRST)',q(1n,25n),[0n],{key:false,pictType:2,interlaced:true,topFieldFirst:false,width:2,height:2}).decisions).toEqual(['keep']);
  expect(decide('key+eq(pict_type,P)',q(1n,25n),[0n],{key:false,pictType:3,interlaced:false,topFieldFirst:false,width:2,height:2}).decisions).toEqual(['drop']);
  // Field filters set AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST; the event flags reach select_frame.
  expect(intraFrameInfo({width:2,height:2},true,true)).toEqual({key:true,pictType:1,interlaced:true,topFieldFirst:true,width:2,height:2});
  expect(intraFrameInfo({width:2,height:2},true)).toMatchObject({interlaced:true,topFieldFirst:false});
  expect(decide('eq(interlace_type,TOPFIRST)',q(1n,25n),[0n],intraFrameInfo({width:2,height:2},true,true)).decisions).toEqual(['keep']);
 });
 it('keeps the st/ld slots and the random generator across frames',()=>{
  expect(decide('st(0,ld(0)+1);lt(ld(0),3)',q(1n,25n),[0n,1n,2n,3n]).decisions).toEqual(['keep','keep','drop','drop']);
  const a=decide('lt(random(0),0.5)',q(1n,25n),[0n,1n,2n,3n,4n,5n,6n,7n]).decisions,b=decide('lt(random(0),0.5)',q(1n,25n),[0n,1n,2n,3n,4n,5n,6n,7n]).decisions;
  expect(a).toEqual(b);
 });
 it('holds constant state over 10k frames',()=>{
  const selector=createVideoSelectSelector('st(1,ld(1)+n);gte(mod(ld(1),7),3)',q(1n,25n),'linux-x64'),before=selector.stateBytes;
  let kept=0;for(let n=0;n<10000;n++)if(selector.frame(BigInt(n),info)==='keep')kept++;
  expect(selector.stateBytes).toBe(before);expect(before).toBe(selectStateBytes);expect(selectStateBytes).toBe(selectVariables.length*8+10*8+10*32+16);
  expect(kept).toBeGreaterThan(0);expect(kept).toBeLessThan(10000);
  expect(()=>createVideoSelectSelector('1',q(0n,1n),'darwin-arm64')).toThrow('Invalid select link time base');
 });
});
describe('select on the activation and timed paths',()=>{
 const shape={format:'gray',width:2,height:2},time=q(1n,25n),rate=q(25n,1n);
 const input=(n:number):VideoFrameData=>({width:2,height:2,pixelFormat:'gray',planes:[Uint8Array.of(n,n+1,n+2,n+3)],linesizes:[2],pts:{value:BigInt(n),timeBase:time},metadata:{}});
 const create=(description:string)=>createFrameActors(description,{maxSteps:4096,maxQueuedFrames:16,maxQueuedBytes:1<<16,maxFrameBytes:1<<12,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase:time,frameRate:rate,geometry:shape}]});
 async function actor(description:string,frames:number){
  const actors=create(description);
  try{for(let n=0;n<frames;n++)if(!actors.closedInputs[0])actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:input(n)});if(!actors.closedInputs[0])actors.endInput(0,EOF,BigInt(frames));const pts:(bigint|null)[]=[];
   for(let attempt=0;attempt<64;attempt++){const result=await actors.readFrame(0);if(result.code!==0)return {pts,code:result.code,status:result.pts,raw:result.rawPts};pts.push(result.event!.frame.pts?.value??null);}throw new Error('Actor output did not end');}finally{actors.dispose();}
 }
 async function timed(description:string,frames:number){
  const store=():Store<TimedVideoOutputEvent>=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,value);},async read(index){return values.get(index)!;},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
  const pts:(bigint|null)[]=[],ends:TimedVideoOutputEvent[]=[];
  const source=()=>({async *[Symbol.asyncIterator]():AsyncGenerator<TimedVideoOutputEvent>{for(let n=0;n<frames;n++)yield {kind:'frame',frame:input(n),duration:1n};yield {kind:'end',status:'eof',pts:BigInt(frames),rawPts:BigInt(frames),inputPts:null,secondaryErrors:[]};}});
  await executeTimedGraph(planTimedVideoGraph(description,[{geometry:shape,timeBase:time,frameRate:rate}],[null]),[source],store,{numericProfile:'darwin-arm64',maxFrameBytes:1<<12,maxStateBytes:1<<20,arithmetic:'scalar',maxEvents:64,maxSyncResidentBytes:1<<16,maxOperatorSteps:4096,async frame(_output,event){pts.push(event.frame.pts?.value??null);},async terminal(_output,event){ends.push(event);}});
  return {pts,end:ends[0]};
 }
 it('passes kept frames unchanged and forwards the input EOF',async()=>{
  expect(await actor('select=not(mod(n\\,3))',8)).toMatchObject({pts:[0n,3n,6n],code:EOF,status:8n,raw:8n});
  expect(await actor('select=0',4)).toMatchObject({pts:[],code:EOF,status:4n});
  expect(await actor('select=lt(n\\,4),setpts=N',8)).toMatchObject({pts:[0n,1n,2n,3n],code:EOF});
  expect(await actor('trim=start_frame=2,select=lt(selected_n\\,2)',8)).toMatchObject({pts:[2n,3n],code:EOF,status:8n});
  const pulled=await timed('select=between(n\\,2\\,4)',8);expect(pulled.pts).toEqual([2n,3n,4n]);expect(pulled.end).toMatchObject({kind:'end',status:'eof',pts:8n});
  expect((await timed('hflip,select=gte(t\\,0.2),scale=4:4',8)).pts).toEqual([5n,6n,7n]);
  expect((await timed('select=eq(n\\,1),trim=end_frame=1',4)).pts).toEqual([1n]);
 });
 it('runs on the actor and timed paths only, with bounded state, and refuses runtime commands',async()=>{
  const select=videoOperator('select')!;
  expect(select.role).toBe('select');expect(select.paths).toEqual(['actor','timed']);expect(select.refusesCommands).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('select',path)).toBe(false);
  expect(()=>compileVideoFilterChain('select=1')).toThrow('Unsupported video filter');
  expect(()=>compileVideoFilterGraph('[0:v]select=1[o]')).toThrow('Unsupported video filter');
  const step=select.parseTimed!({name:'select',options:'not(mod(n\\,2))'}).configuration as never;
  expect(select.selector!(step,time,'darwin-arm64').stateBytes).toBe(selectStateBytes);
  expect(()=>select.selector!(step,time)).toThrow('select needs an explicit expression numericProfile');
  const actors=create('select=1,setpts=PTS');
  try{
   for(const [command,argument]of [['enable','0'],['expr','0'],['w','2'],['bogus','1']] as const)expect(()=>actors.sendFilterCommand('select',command,argument),command).toThrow('select runtime commands are not implemented');
   expect(()=>actors.sendFilterCommand('all','enable','0')).toThrow('select runtime commands are not implemented');
   expect(()=>actors.queueFilterCommand('Parsed_select_0','expr','0',0)).toThrow('select runtime commands are not implemented');
   expect(()=>actors.setEnableCommand(0,'0')).toThrow('select runtime commands are not implemented');
   expect(()=>actors.setptsCommand(0,'0')).toThrow('select runtime commands are not implemented');
   // ping answers as on every filter, and commands for other nodes are unaffected.
   expect(actors.sendFilterCommand('select','ping','').code).toBe(0);
   expect(actors.sendFilterCommand('setpts','expr','PTS*2').code).toBe(0);
  }finally{actors.dispose();}
  // Dropped frames are released at once: interleaved delivery never holds more than the frame in flight.
  const bounded=createFrameActors('select=gte(n\\,298)',{maxSteps:4096,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<12,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase:time,frameRate:rate,geometry:shape}]});
  try{const kept:bigint[]=[];for(let n=0;n<300;n++){bounded.sendFrameInput(0,{kind:'frame',duration:1n,frame:input(n%250)});const result=await bounded.readFrame(0);if(result.code===0)kept.push(result.event!.frame.pts!.value);}
   expect(kept).toEqual([48n,49n]);expect(bounded.retainedPayload.frames).toBe(0);expect(bounded.retainedPayload.peakFrames).toBeLessThanOrEqual(2);}finally{bounded.dispose();}
 });
});
