import {describe,expect,it} from 'vitest';
import {parseFadeOptions,configureFade,createFadeState,fadeVideoFrame,fadePixelFormats,fadeAlphaPixelFormats,fadeExecutableFormats,fadeStateBytes,videoOperator,chainOnlyVideoOperator,supportsVideoPath,planTimedVideoGraph,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoFadeSettings} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {negotiableFormat,executableFormat} from '../../packages/avfilter/src/video-ops/formats.js';
const tb25={num:1n,den:25n},settings=(patch:Partial<VideoFadeSettings>={}):VideoFadeSettings=>({...parseFadeOptions(null),...patch});
const failure=(args:string)=>{try{parseFadeOptions(args);}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('parsed '+args);};
const factors=(state:ReturnType<typeof createFadeState>,pts:readonly (bigint|null)[])=>pts.map(value=>state.factor(value));
describe('fade options',()=>{
 it('parses fade_options with the Native defaults, shorthand order, aliases and overrides',()=>{
  expect(parseFadeOptions(null)).toEqual({type:'in',startFrame:0,nbFrames:25,alpha:false,startTime:0n,duration:0n});
  expect(parseFadeOptions('out:3:7:1:0.5:1.25:black')).toEqual({type:'out',startFrame:3,nbFrames:7,alpha:true,startTime:500000n,duration:1250000n});
  expect(parseFadeOptions('t=1:s=2:n=3:st=4:d=5:c=0x000000')).toEqual({type:'out',startFrame:2,nbFrames:3,alpha:false,startTime:4000000n,duration:5000000n});
  expect(parseFadeOptions('type=out:type=in:nb_frames=max:start_frame=none')).toMatchObject({type:'in',nbFrames:2147483647,startFrame:0});
  expect(parseFadeOptions('n=default:s=min:alpha=YES')).toMatchObject({nbFrames:25,startFrame:0,alpha:true});
  expect(parseFadeOptions('alpha=:t=-0:n=+007')).toMatchObject({alpha:false,type:'in',nbFrames:7});
  expect(parseFadeOptions(' in : 1 : 4 :')).toMatchObject({type:'in',startFrame:1,nbFrames:4});
 });
 it('keeps the Native statuses and refuses what is not implemented',()=>{
  expect(failure('bogus=1')).toEqual({message:"Error applying option 'bogus' to filter 'fade': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['n=0','n'],['s=-1','s'],['t=2','t'],['s=all','s'],['n=none','n'],['st=-1','st'],['n=2147483648','n'],
   ['n=inf','n'],['s=infinity','s'],['t=inf','t'],['n=INF','n'],['s=Inf','s'],['n=Infinity','n'],['t=infk','t'],['n=INFdB','n'],['s=infKiB','s'],['n=infmi','n'],['s=infdBB','s']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'fade': Result too large`,exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['t=foo','t'],['t=','t'],['s=in','s'],['alpha=2','alpha'],['alpha=auto','alpha'],['d=abc','d'],['c=0x00000','c'],['c=black@2','c'],
   ['n=constructor','n'],['n=hasOwnProperty','n'],['s=toString','s'],['t=valueOf','t'],['t=__proto__','t'],['s=isPrototypeOf','s'],['n=__defineGetter__','n'],
   ['n=infin','n'],['s=infE5','s'],['t=inf2','t'],['n=nan','n'],['s=NaN','s'],['d=constructor','d']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'fade': Invalid argument`,exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('t=in:5')).toEqual({message:"No option name near '5'",exitCode:234,diagnostic:'invalid-arguments'});
  for(const args of ['c=red','c=white','c=0x000001','c=black@0.5','enable=1','threads=2',"t=\\'in\\'",'n=1.5','s=PI','t=in+1'])expect(failure(args).diagnostic,args).toBe('unsupported-filter');
  for(const args of ['c=black','c=0x000000','c=#000000ff','c=black@1','c=0x000000@1.0'])expect(()=>parseFadeOptions(args),args).not.toThrow();
 });
});
describe('fade state',()=>{
 it('computes fade_per_frame before a duration zeroes nb_frames and rescales start and duration to the link',()=>{
  expect(configureFade(settings({nbFrames:3,duration:400000n,startTime:200000n}),{num:1n,den:90000n})).toEqual({fadePerFrame:21845,nbFrames:0,durationPts:36000n,startTimePts:18000n});
  expect(configureFade(settings({duration:10n}),tb25)).toEqual({fadePerFrame:2621,nbFrames:0,durationPts:0n,startTimePts:0n});
 });
 it('fades by frame count, inverts fade out and latches the mixed starts',()=>{
  expect(factors(createFadeState(settings({nbFrames:4}),tb25),[0n,1n,2n,3n,4n,5n,6n])).toEqual([0,16384,32768,49152,65535,65535,65535]);
  expect(factors(createFadeState(settings({type:'out',startFrame:2,nbFrames:2}),tb25),[0n,1n,2n,3n,4n,5n])).toEqual([65535,65535,65535,32767,0,0]);
  expect(factors(createFadeState(settings({nbFrames:1,startFrame:3}),tb25),[0n,1n,2n,3n,4n,5n])).toEqual([0,0,0,0,65535,65535]);
  // start_time with a frame fade latches start_frame; start_frame with a time fade latches start_time_pts.
  expect(factors(createFadeState(settings({startTime:200000n,nbFrames:2}),tb25),[3n,4n,5n,6n,7n,8n])).toEqual([0,0,0,32768,65535,65535]);
  expect(factors(createFadeState(settings({startFrame:2,duration:120000n}),tb25),[0n,1n,2n,3n,4n,5n,6n])).toEqual([0,0,0,21845,43690,65535,65535]);
 });
 it('fades by time with unsigned int64 arithmetic and falls back to frames when the duration rounds to 0',()=>{
  expect(factors(createFadeState(settings({startTime:200000n,duration:400000n}),tb25),[4n,5n,6n,7n,9n,15n,16n])).toEqual([0,0,6553,13107,26214,65535,65535]);
  // A negative pts compares as a huge unsigned value: it starts the fade and ends it at once.
  expect(factors(createFadeState(settings({duration:400000n}),tb25),[-1n,0n])).toEqual([65535,65535]);
  expect(factors(createFadeState(settings({duration:10n,startFrame:3}),tb25),[0n,1n,2n,3n,4n,5n])).toEqual([0,0,0,0,65535,65535]);
  // start_frame + nb_frames beyond INT_MAX never ends the fade.
  expect(factors(createFadeState(settings({startTime:200000n,nbFrames:2147483647}),tb25),[5n,6n,7n,8n])).toEqual([0,0,0,0]);
  expect(factors(createFadeState(settings({startFrame:100,nbFrames:5}),tb25),[0n,1n,null])).toEqual([0,0,0]);
 });
});
const frame=(format:string,width:number,height:number,fill:(plane:number,index:number)=>number):VideoFrameData=>{const layout=pixelLayout(format,width,height);return {width,height,pixelFormat:format,planes:layout.planes.map((plane,index)=>Uint8Array.from({length:plane.bytes},(_,at)=>fill(index,at))),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:{value:0n,timeBase:tb25},metadata:{}};};
describe('fade kernels',()=>{
 it('fades luma to studio black, chroma to 128 and leaves the input untouched',()=>{
  const input=frame('yuv420p',3,3,(plane)=>plane?200:255),output=fadeVideoFrame(input,32768,false,{maxFrameBytes:1<<16});
  expect([...output.planes[0]!]).toEqual(Array(9).fill(136));expect([...output.planes[1]!]).toEqual(Array(4).fill(164));expect([...input.planes[0]!]).toEqual(Array(9).fill(255));
  expect([...fadeVideoFrame(frame('yuv444p',1,1,()=>0),0,false,{maxFrameBytes:64}).planes.flatMap(plane=>[...plane])]).toEqual([16,128,128]);
 });
 it('fades every packed RGB byte including alpha, every gbrp plane, and only alpha with alpha=1',()=>{
  expect([...fadeVideoFrame(frame('rgba',1,1,()=>200),0,false,{maxFrameBytes:64}).planes[0]!]).toEqual([0,0,0,0]);
  expect([...fadeVideoFrame(frame('gbrp',1,1,()=>100),32768,false,{maxFrameBytes:64}).planes.flatMap(plane=>[...plane])]).toEqual([50,50,50]);
  expect([...fadeVideoFrame(frame('argb',2,1,()=>100),0,true,{maxFrameBytes:64}).planes[0]!]).toEqual([0,100,100,100,0,100,100,100]);
  const yuva=fadeVideoFrame(frame('yuva420p',2,2,()=>100),0,true,{maxFrameBytes:64});expect(yuva.planes.map(plane=>[...plane])).toEqual([[100,100,100,100],[100],[100],[0,0,0,0]]);
  // yuva420p is not a studio-level format: luma fades to 0 without alpha.
  expect([...fadeVideoFrame(frame('yuva420p',2,2,()=>100),0,false,{maxFrameBytes:64}).planes[0]!]).toEqual([0,0,0,0]);
  expect(()=>fadeVideoFrame(frame('gray',1,1,()=>0),0,false,{maxFrameBytes:64})).toThrow('fade pixel format gray is not implemented');
 });
});
describe('fade descriptor',()=>{
 it('declares the Native format lists, a chain-only stateful operator and the executable subset',()=>{
  const op=videoOperator('fade')!;
  expect(op.role).toBe('frame');expect(op.paths).toEqual(['actor','timed']);expect(chainOnlyVideoOperator('fade')).toBe(true);expect(op.refusesCommands).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('fade',path)).toBe(false);
  expect(fadePixelFormats).toHaveLength(48);expect(fadeAlphaPixelFormats).toHaveLength(19);
  for(const format of [...fadePixelFormats,...fadeAlphaPixelFormats])expect(negotiableFormat(format),format).toBe(true);
  expect(fadeExecutableFormats.every(format=>executableFormat(format)&&fadePixelFormats.includes(format))).toBe(true);
  const step={name:'fade',settings:settings()} as never;
  expect(op.formats!(step)).toBe(fadePixelFormats);expect(op.formats!({name:'fade',settings:settings({alpha:true})} as never)).toBe(fadeAlphaPixelFormats);
  for(const format of ['yuv411p','yuvj420p','yuv440p','gbrap','yuva422p','yuv420p10le'])expect(()=>op.validate!(format,step),format).toThrow(`fade pixel format ${format} is not implemented`);
  const instance=op.instance!(step,tb25);expect(instance.stateBytes).toBe(fadeStateBytes);
 });
 it('keeps one state per instance and passes frames unchanged at factor 65535',()=>{
  const op=videoOperator('fade')!,step={name:'fade',settings:settings({nbFrames:1})} as never,first=op.instance!(step,tb25),second=op.instance!(step,tb25),input=frame('yuv444p',1,1,()=>200);
  expect([...first.frame(input,{maxFrameBytes:64}).planes[0]!]).toEqual([16]);expect(first.frame(input,{maxFrameBytes:64})).toBe(input);
  expect([...second.frame(input,{maxFrameBytes:64}).planes[0]!]).toEqual([16]);
 });
 it('negotiates gray to an executable format and refuses alpha formats without frames before output',()=>{
  const source=(format:string)=>({geometry:{format,width:8,height:6},timeBase:tb25,frameRate:{num:25n,den:1n}});
  const plan=planTimedVideoGraph('[in]fade=n=3[out]',[source('gray')],[null]),fade=plan.nodes.find(node=>node.name==='fade')!;
  expect(fadeExecutableFormats).toContain(fade.inputs[0]!.format);
  expect(planTimedVideoGraph('[in]fade=alpha=1[out]',[source('gbrp')],[null]).nodes.find(node=>node.name==='fade')!.inputs[0]!.format).toBe('argb');
  expect(()=>planTimedVideoGraph('[in]fade=alpha=1[out]',[source('yuv444p')],[null])).toThrow('fade pixel format yuva444p is not implemented');
 });
});
