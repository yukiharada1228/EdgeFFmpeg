import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {planTimedVideoGraph,videoOperator,VideoFilterParseError,chainOnlyVideoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoRateOutput,VideoFilterReport} from '@edge-ffmpeg/avfilter';
import {blackdetectOperator,blackMinDurationTicks,blackPixelThreshold,countBlackPixels,createBlackdetectConverter,parseBlackdetectOptions} from '../../packages/avfilter/src/video-ops/blackdetect.js';
import {createFreezedetectConverter,freezedetectOperator,freezeMafd,parseFreezedetectOptions} from '../../packages/avfilter/src/video-ops/freezedetect.js';
import {createScdetConverter,parseScdetOptions,scdetOperator,sceneMafd,sceneScore} from '../../packages/avfilter/src/video-ops/scdet.js';
import {sadGeometry,sceneSad} from '../../packages/avfilter/src/video-detect.js';
/** A frame with padded strides; fill(plane, x, y) gives each sample. */
const frame=(pixelFormat:string,width:number,height:number,fill:(plane:number,x:number,y:number)=>number,pts=0n,metadata:Record<string,unknown>={}):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+3+index,data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes).fill(0xee);for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)data[y*stride+x]=fill(index,x,y)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:pts,timeBase:{num:1n,den:25n}},metadata};
};
const noise=(seed:number)=>{let state=seed>>>0;return ()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state>>>24;};};
const fails=(action:()=>unknown,status:number,pattern:RegExp)=>{try{action();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(status);expect((error as Error).message).toMatch(pattern);return;}throw new Error('Expected a failure');};
/** av_ts_make_time_string2 restated for the values used here: %.6g-like trimming of the seconds value. */
/** printf "%.3f" for non-negative doubles: the exact decimal expansion (toFixed(60)) rounded half to even. */
const fixed3=(value:number)=>{const [whole,fraction]=value.toFixed(60).split('.') as [string,string];const kept=BigInt(whole+fraction.slice(0,3)),rest=fraction.slice(3),half=rest[0]==='5'&&/^5 0*$/.test(rest[0]+' '+rest.slice(1));const up=rest[0]!>'5'||rest[0]==='5'&&(!half||kept%2n===1n);const digits=String(kept+(up?1n:0n)).padStart(4,'0');return digits.slice(0,-3)+'.'+digits.slice(-3);};
const seconds=(ticks:bigint,den:bigint)=>{const value=Number(ticks)/Number(den);return value===0?'0':String(Number(value.toFixed(6)));};

it('parses the three option tables in shorthand order with aliases, expressions and Native statuses',()=>{
 expect(parseBlackdetectOptions(null)).toEqual({name:'blackdetect',blackMinDuration:2,pictureBlackRatio:0.98,pixelBlack:0.1,alpha:false});
 expect(parseBlackdetectOptions('0.5:0.7:0.2:1')).toEqual({name:'blackdetect',blackMinDuration:0.5,pictureBlackRatio:0.7,pixelBlack:0.2,alpha:true});
 expect(parseBlackdetectOptions('black_min_duration=1:pic_th=0.5:pix_th=0.1+0.1:alpha=yes:d=3')).toMatchObject({blackMinDuration:3,pictureBlackRatio:0.5,pixelBlack:0.1+0.1,alpha:true});
 expect(parseBlackdetectOptions('d=max:pic_th=min:pixel_black_th=default')).toMatchObject({blackMinDuration:Number.MAX_VALUE,pictureBlackRatio:0,pixelBlack:0.1});
 expect(parseFreezedetectOptions(null)).toEqual({name:'freezedetect',noise:0.001,duration:2000000n});
 expect(parseFreezedetectOptions('0.25:1.5')).toEqual({name:'freezedetect',noise:0.25,duration:1500000n});
 expect(parseFreezedetectOptions('noise=0.1:duration=1.25:n=0.2')).toEqual({name:'freezedetect',noise:0.2,duration:1250000n});
 expect(parseFreezedetectOptions('d=40ms')).toMatchObject({duration:40000n});
 expect(parseScdetOptions(null)).toEqual({name:'scdet',threshold:10,pass:false});
 expect(parseScdetOptions('5:1')).toEqual({name:'scdet',threshold:5,pass:true});
 expect(parseScdetOptions('threshold=20:sc_pass=on:t=30:s=0')).toEqual({name:'scdet',threshold:30,pass:false});
 fails(()=>parseBlackdetectOptions('pic_th=1.5'),222,/'pic_th' to filter 'blackdetect': Result too large/);
 fails(()=>parseBlackdetectOptions('d=-0.1'),222,/Result too large/);
 fails(()=>parseBlackdetectOptions('d=abc'),234,/Unable to parse "d" option value "abc"/);
 fails(()=>parseBlackdetectOptions('pix_th=0/0'),234,/Unable to parse "pix_th"/);
 fails(()=>parseBlackdetectOptions('alpha=3'),234,/as boolean/);
 fails(()=>parseBlackdetectOptions('bogus=1'),8,/'bogus' to filter 'blackdetect': Option not found/);
 fails(()=>parseBlackdetectOptions('1:0.5:3'),222,/'pixel_black_th' to filter 'blackdetect'/);fails(()=>parseBlackdetectOptions('1:2:3:4:5'),234,/No option name near '5'/);
 // Values apply in order as Native's av_opt_set_dict does: the first failing one wins, overridden values included.
 fails(()=>parseScdetOptions('t=200:bar=1'),222,/'t'/);fails(()=>parseScdetOptions('bar=1:t=200'),8,/'bar'/);fails(()=>parseScdetOptions('s=5:t=200'),234,/"s"/);fails(()=>parseScdetOptions('t=200:t=5'),222,/'t'/);fails(()=>parseFreezedetectOptions('d=1:duration=x'),234,/"duration" option value "x" as duration/);
 fails(()=>parseBlackdetectOptions('1:0.5:0.5:0:5'),234,/No option name near '5'/);
 fails(()=>parseBlackdetectOptions('enable=1'),176,/Timeline \('enable' option\) not supported with filter 'blackdetect'/);
 fails(()=>parseBlackdetectOptions('threads=2'),1,/generic option threads/);
 fails(()=>parseFreezedetectOptions('d=-1'),222,/'d' to filter 'freezedetect': Result too large/);
 fails(()=>parseFreezedetectOptions('d=x'),234,/as duration/);
 fails(()=>parseFreezedetectOptions('n=1.01'),222,/Result too large/);
 fails(()=>parseScdetOptions('t=100.5'),222,/'t' to filter 'scdet'/);
 fails(()=>parseScdetOptions('s=maybe'),234,/"s" option value "maybe" as boolean/);
 // Option errors win over enable=, as ff_filter_opt_parse applies every value first.
 fails(()=>parseScdetOptions('enable=1:t=200'),222,/Result too large/);
});

it('counts black pixels, thresholds and minimum durations like vf_blackdetect.c at depth 8',()=>{
 // pixel_black_th_i: full range pix_th*255, limited 16 + pix_th*219, both truncated to unsigned.
 for(const value of [0,0.1,0.15,0.2,0.5,0.999,1])for(const full of [false,true]){const naive=full?Math.floor(value*255):Math.floor(16+value*219);expect(blackPixelThreshold(value,full),`${value}/${full}`).toBe(naive);}
 const next=noise(5);
 for(const [width,height]of [[1,1],[7,3],[16,9]] as const){
  const data=Uint8Array.from({length:(width+5)*height},()=>next());
  for(const threshold of [0,25,37,128,255]){let naive=0;for(let y=0;y<height;y++)for(let x=0;x<width;x++)if(data[y*(width+5)+x]!<=threshold)naive++;expect(countBlackPixels(data,width+5,width,height,threshold)).toBe(naive);}
 }
 expect(blackMinDurationTicks(2,{num:1n,den:25n})).toBe(50n);expect(blackMinDurationTicks(0.1,{num:1n,den:25n})).toBe(2n);expect(blackMinDurationTicks(0.11,{num:1n,den:100n})).toBe(11n);
 expect(blackMinDurationTicks(Number.MAX_VALUE,{num:1n,den:25n})).toBe((1n<<63n)-1n);expect(blackMinDurationTicks(0,{num:1001n,den:30000n})).toBe(0n);
});

it('computes the scene SAD, the plane geometry and the freezedetect and scdet mafd from the C formulas',()=>{
 // av_image_get_linesize and h >> log2_chroma_h for planes 1 and 2 (rounded down), h otherwise.
 expect(sadGeometry('yuv420p',7,5)).toEqual({widths:[7,4,4,0],heights:[5,2,2,5]});
 expect(sadGeometry('nv12',7,5)).toEqual({widths:[7,8,0,0],heights:[5,2,2,5]});
 expect(sadGeometry('rgb24',7,5)).toEqual({widths:[21,0,0,0],heights:[5,2,2,5].map((h,i)=>i===1||i===2?5:h)});
 expect(sadGeometry('yuva420p',6,3)).toEqual({widths:[6,3,3,6],heights:[3,1,1,3]});
 expect(sadGeometry('gbrp',3,2)).toEqual({widths:[3,3,3,0],heights:[2,2,2,2]});
 expect(sadGeometry('bgra',3,2).widths).toEqual([12,0,0,0]);
 const next=noise(9),a=Uint8Array.from({length:40},()=>next()),b=Uint8Array.from({length:50},()=>next());
 let naive=0;for(let y=0;y<4;y++)for(let x=0;x<6;x++)naive+=Math.abs(a[y*10+x]!-b[y*12+x]!);expect(sceneSad(a,10,b,12,6,4)).toBe(naive);
 for(const format of ['yuv420p','nv21','gray','rgb24','gbrp','yuva420p','argb']){
  const x=frame(format,7,5,(plane,i,j)=>plane*31+i*7+j*3),y=frame(format,7,5,(plane,i,j)=>plane*31+i*7+j*3+((i+j)%3===0?5:0));
  const g=sadGeometry(format,7,5);let sad=0,count=0;
  for(let plane=0;plane<4;plane++)if(g.widths[plane]){for(let j=0;j<g.heights[plane]!;j++)for(let i=0;i<g.widths[plane]!;i++)sad+=Math.abs(y.planes[plane]![j*y.linesizes[plane]!+i]!-x.planes[plane]![j*x.linesizes[plane]!+i]!);count+=g.widths[plane]!*g.heights[plane]!;}
  expect(freezeMafd(x,y),format).toBe(sad/count/256);
  let sad0=0;for(let j=0;j<g.heights[0]!;j++)for(let i=0;i<g.widths[0]!;i++)sad0+=Math.abs(x.planes[0]![j*x.linesizes[0]!+i]!-y.planes[0]![j*y.linesizes[0]!+i]!);
  expect(sceneMafd(x,y),format).toBe(sad0*100/(g.widths[0]!*g.heights[0]!)/256);
 }
 // av_clipf(FFMIN(mafd, diff), 0, 100): the minimum is narrowed to float before printing with %0.3f.
 expect(sceneScore(0.0005,0)).toBe(Math.fround(0.0005));expect(sceneScore(0.0005,0)).not.toBe(0.0005);
 expect(fixed3(26.5625)).toBe('26.562');expect(fixed3(0.0015)).toBe('0.002');expect(fixed3(2.0005)).toBe('2.001');
 expect(sceneScore(30,10)).toBe(20);expect(sceneScore(5,10)).toBe(5);expect(sceneScore(250,0)).toBe(100);
});

type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint};
/** A pushed-frame output: the detection filters never generate frames. */
type Pushed<F>=Extract<VideoRateOutput<F>,{readonly generated?:undefined}>;
const pushed=<F,>(outputs:Iterable<VideoRateOutput<F>>):Pushed<F>[]=>[...outputs].map(output=>{if(output.generated)throw new Error('Unexpected generated frame');return output as Pushed<F>;});
const drive=<F extends Frame>(create:(report:VideoFilterReport,released:number[])=>{push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>;end(pts:bigint|null):{frames:Iterable<VideoRateOutput<F>>;statusPts:bigint|null};dispose():void},frames:readonly F[])=>{
 const logs:string[]=[],released:number[]=[],report:VideoFilterReport={log(instance,level,text){expect(level).toBe(32);logs.push(`[${instance}] ${text}`);}};
 const converter=create(report,released),outputs:Pushed<F>[]=[];
 for(const f of frames)outputs.push(...pushed(converter.push(f,f.video.pts!.value)));
 const end=converter.end(null);outputs.push(...pushed(end.frames));const statusPts=end.statusPts;converter.dispose();
 return {logs,outputs,released,statusPts};
};
const base={duration:(f:Frame)=>f.duration,video:(f:Frame)=>f.video,bytes:(f:Frame)=>f.video.planes.reduce((sum,plane)=>sum+plane.length,0),maxFrameBytes:1<<20};

it('runs blackdetect as an independent state machine predicts: metadata on interval edges, logs at the end and at uninit',()=>{
 const levels=[5,5,60,5,5,5,60,60,5,5],clock={timeBase:{num:1n,den:10n},frameRate:{num:10n,den:1n}};
 for(const [format,full]of [['gray',true],['yuv420p',false],['nv12',false]] as const)for(const options of ['d=0','d=0.2:pic_th=0.5','pix_th=0.3:d=0.1']){
  const step=parseBlackdetectOptions(options),frames=levels.map((level,n)=>({id:n,video:frame(format,6,4,(plane,x)=>plane?128:x===0?200:level+(full?0:25),BigInt(n)),duration:1n}));
  const {logs,outputs,released,statusPts}=drive<Frame>((report,released)=>createBlackdetectConverter<Frame>(step,clock,{...base,report,instance:'Parsed_blackdetect_3',release:f=>{released.push(f.id);}}),frames);
  // Naive restatement: one column of 200 in six; a frame is black when 5/6 of its luma is at or under the threshold.
  const threshold=full?Math.floor(step.pixelBlack*255):Math.floor(16+step.pixelBlack*219),minimum=BigInt(Math.trunc(step.blackMinDuration*10));const expectedLogs:string[]=[],expectedMeta:(Record<string,string>|undefined)[]=[];let started=false,start=0n;
  for(const [n,level]of levels.entries()){const value=level+(full?0:25),ratio=(value<=threshold?20:0)/24,pts=BigInt(n);let meta:Record<string,string>|undefined;
   if(ratio>=step.pictureBlackRatio){if(!started){started=true;start=pts;meta={'lavfi.black_start':seconds(pts,10n)};}}
   else if(started){started=false;if(pts-start>=minimum)expectedLogs.push(`[Parsed_blackdetect_3] black_start:${seconds(start,10n)} black_end:${seconds(pts,10n)} black_duration:${seconds(pts-start,10n)}\n`);meta={'lavfi.black_end':seconds(pts,10n)};}
   expectedMeta.push(meta);}
  if(started&&9n-start>=minimum)expectedLogs.push(`[Parsed_blackdetect_3] black_start:${seconds(start,10n)} black_end:0.9 black_duration:${seconds(9n-start,10n)}\n`);
  const label=`${format}/${options}`;expect(logs,label).toEqual(expectedLogs);expect(outputs.map(o=>o.metadata),label).toEqual(expectedMeta);
  expect(outputs.map(o=>[o.frame.id,o.pts,o.duration]),label).toEqual(frames.map(f=>[f.id,BigInt(f.id),null]));expect(released,label).toEqual(frames.map(f=>f.id));expect(statusPts,label).toBe(9n);
 }
 // alpha=1 checks plane 3 with the full-range threshold.
 const alpha=parseBlackdetectOptions('alpha=1:d=0'),frames=[0,1].map(n=>({id:n,video:frame('yuva420p',4,2,(plane)=>plane===3?(n?200:10):0,BigInt(n)),duration:1n}));
 const run=drive<Frame>(report=>createBlackdetectConverter<Frame>(alpha,{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{...base,report,instance:'bd'}),frames);
 expect(run.outputs.map(o=>o.metadata)).toEqual([{'lavfi.black_start':'0'},{'lavfi.black_end':'0.04'}]);expect(run.logs).toEqual(['[bd] black_start:0 black_end:0.04 black_duration:0.04\n']);
 // A JPEG-range frame of a regular YUV format uses the full-range threshold.
 const jpeg=drive<Frame>(report=>createBlackdetectConverter<Frame>(parseBlackdetectOptions('d=0'),{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{...base,report}),[{id:0,video:frame('yuv420p',2,2,()=>30,0n,{colorRange:2}),duration:1n}]);
 expect(jpeg.outputs[0]!.metadata).toBeUndefined();
});

it('runs freezedetect and scdet as independent state machines predict, with drops, references and discontinuities',()=>{
 const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},next=noise(77);
 const content=[0,0,0,1,1,1,1,1,2,3,3,3].map(k=>k===1?200:k===3?90:next()),frames=content.map((value,n)=>({id:n,video:frame('yuv420p',6,4,(plane,x,y)=>value+((x+y+n)%7===0&&n===5?1:0),BigInt(n)),duration:1n}));
 for(const options of ['d=0','n=0.0001:d=0.04','d=0.08','n=0.5:d=0']){
  const step=parseFreezedetectOptions(options),{logs,outputs,released}=drive<Frame>((report,released)=>createFreezedetectConverter<Frame>(step,clock,{...base,report,instance:'fd',release:f=>{released.push(f.id);}}),frames);
  // Naive restatement of activate with every pts valid: duration in microseconds from the reference frame.
  const expectedLogs:string[]=[],expectedMeta:(Record<string,string>|undefined)[]=[];let reference:number|null=null,frozenState=false;
  for(let n=0;n<frames.length;n++){let frozen=false,meta:Record<string,string>|undefined;
   if(reference!==null){const duration=BigInt(n-reference)*40000n;frozen=freezeMafd(frames[reference]!.video,frames[n]!.video)<=step.noise;
    if(duration>=step.duration){const set=(k:string,v:string)=>{expectedLogs.push(`[fd] ${k}: ${v}\n`);(meta??={})[k]=v;};
     if(!frozenState)set('lavfi.freezedetect.freeze_start',seconds(BigInt(reference),25n));
     if(!frozen){set('lavfi.freezedetect.freeze_duration',seconds(duration,1000000n));set('lavfi.freezedetect.freeze_end',seconds(BigInt(n),25n));}
     frozenState=frozen;}}
   if(!frozen)reference=n;expectedMeta.push(meta);}
  expect(logs,options).toEqual(expectedLogs);expect(outputs.map(o=>o.metadata),options).toEqual(expectedMeta);expect(outputs.length).toBe(frames.length);expect([...released].sort((a,b)=>a-b),options).toEqual(frames.map(f=>f.id));
 }
 // A backwards pts is a discontinuity: the duration counts frames over the link frame rate.
 const jump=[5n,6n,7n,2n].map((pts,n)=>({id:n,video:frame('gray',4,4,()=>50,pts),duration:1n}));
 const discontinuity=drive<Frame>(report=>createFreezedetectConverter<Frame>(parseFreezedetectOptions('d=0.1'),{timeBase:{num:1n,den:25n},frameRate:{num:20n,den:1n}},{...base,report,instance:'fd'}),jump);
 // Frame 4 of the link against reference frame 1: three frames at 20 fps are 150000 us.
 expect(discontinuity.logs).toEqual(['[fd] lavfi.freezedetect.freeze_start: 0.2\n']);expect(discontinuity.outputs.map(o=>o.metadata)).toEqual([undefined,undefined,undefined,{'lavfi.freezedetect.freeze_start':'0.2'}]);
 for(const options of ['t=0','t=10','t=5:s=1','t=100:s=1']){
  const step=parseScdetOptions(options),{logs,outputs,released}=drive<Frame>((report,released)=>createScdetConverter<Frame>(step,clock,{...base,report,instance:'sc',release:f=>{released.push(f.id);}}),frames);
  let previousMafd=0;const expectedLogs:string[]=[],expected:[number,Record<string,string>][]=[];
  for(let n=0;n<frames.length;n++){let score=0;if(n){const mafd=sceneMafd(frames[n-1]!.video,frames[n]!.video);score=Math.min(100,Math.fround(Math.min(mafd,Math.abs(mafd-previousMafd))));previousMafd=mafd;}
   const meta:Record<string,string>={'lavfi.scd.mafd':fixed3(previousMafd),'lavfi.scd.score':fixed3(score)};
   if(score>=step.threshold){meta['lavfi.scd.time']=seconds(BigInt(n),25n);expectedLogs.push(`[sc] lavfi.scd.score: ${fixed3(score)}, lavfi.scd.time: ${seconds(BigInt(n),25n)}\n`);}
   if(!step.pass||score>=step.threshold)expected.push([n,meta]);}
  expect(logs,options).toEqual(expectedLogs);expect(outputs.map(o=>[o.frame.id,o.metadata]),options).toEqual(expected);expect([...released].sort((a,b)=>a-b),options).toEqual(frames.map(f=>f.id));
 }
});

it('declares chain-only rate operators, refuses formats, budgets, malformed storage, several uninit loggers and cancellation',()=>{
 for(const op of [blackdetectOperator,freezedetectOperator,scdetOperator]){expect(videoOperator(op.name)).toBe(op);expect(op).toMatchObject({role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,reportsFrames:true});expect(chainOnlyVideoOperator(op.name)).toBe(true);}
 expect(blackdetectOperator.uninitLog).toBe(true);expect(freezedetectOperator.uninitLog).toBeUndefined();expect(scdetOperator.uninitLog).toBeUndefined();
 expect(blackdetectOperator.formats!(parseBlackdetectOptions('alpha=1'))![0]).toBe('yuva420p');expect(blackdetectOperator.formats!(parseBlackdetectOptions(null))![0]).toBe('gray');
 expect(()=>blackdetectOperator.validate!('yuva444p',parseBlackdetectOptions(null))).toThrow(/blackdetect in pixel format yuva444p is not implemented/);
 expect(()=>blackdetectOperator.validate!('yuv420p',parseBlackdetectOptions('alpha=1'))).toThrow(/not implemented/);
 expect(()=>freezedetectOperator.validate!('gray16le',parseFreezedetectOptions(null))).toThrow(/freezedetect in pixel format gray16le/);
 expect(()=>scdetOperator.validate!('gbrp',parseScdetOptions(null))).toThrow(/scdet in pixel format gbrp/);
 const source={geometry:{format:'gray',width:4,height:4},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
 expect(()=>planTimedVideoGraph('blackdetect,hflip,blackdetect',[source],[null])).toThrow(/Several filters logging at uninit/);expect(()=>planTimedVideoGraph('blackdetect,freezedetect,scdet',[source],[null])).not.toThrow();
 const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},gray=(id:number)=>({id,video:frame('gray',4,4,()=>id*40),duration:1n});
 // Budgets: the reference frame and the pushed frame count against maxStateBytes.
 const tight=createScdetConverter<Frame>(parseScdetOptions(null),clock,{...base,maxStateBytes:80+frame('gray',4,4,()=>0).planes[0]!.length+4});
 expect([...tight.push(gray(0),0n)].length).toBe(1);expect(()=>[...tight.push(gray(1),1n)]).toThrow(/state budget/);tight.dispose();
 // Frames whose layout differs from the declared formats or whose storage is short are refused.
 const rgb=createScdetConverter<Frame>(parseScdetOptions(null),clock,{...base});expect(()=>[...rgb.push({id:0,video:frame('gbrp',4,4,()=>0),duration:1n},0n)]).toThrow(/scdet pixel format gbrp is not implemented/);rgb.dispose();
 const short=createFreezedetectConverter<Frame>(parseFreezedetectOptions(null),clock,{...base});const bad=frame('gray',4,4,()=>0);expect(()=>[...short.push({id:0,video:{...bad,planes:[bad.planes[0]!.subarray(0,5)]},duration:1n},0n)]).toThrow(/stride or storage/);short.dispose();
 const big=createBlackdetectConverter<Frame>(parseBlackdetectOptions(null),clock,{...base,maxFrameBytes:8});expect(()=>[...big.push(gray(0),0n)]).toThrow(/allocation limit/);big.dispose();
 expect(()=>createScdetConverter<Frame>(parseScdetOptions(null),clock,{duration:f=>f.duration})).toThrow(/pixel data/);
 expect(()=>createBlackdetectConverter<Frame>(parseBlackdetectOptions(null),{timeBase:{num:0n,den:1n},frameRate:{num:0n,den:1n}},{...base})).toThrow(/invalid time base/);
 const controller=new AbortController();controller.abort(new Error('stop'));const aborted=createFreezedetectConverter<Frame>(parseFreezedetectOptions(null),clock,{...base,signal:controller.signal});expect(()=>[...aborted.push(gray(0),0n)]).toThrow(/stop/);
 // uninit runs once: dispose after end does not log twice.
 const logs:string[]=[],once=createBlackdetectConverter<Frame>(parseBlackdetectOptions('d=0'),clock,{...base,report:{log:(_i,_l,text)=>{logs.push(text);}}});
 expect([...once.push(gray(0),0n)].length).toBe(1);const end=once.end(1n);expect([...end.frames]).toEqual([]);once.dispose();once.dispose();expect(logs).toEqual(['black_start:0 black_end:0 black_duration:0\n']);
});
