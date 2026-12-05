import {it,expect} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {createDynamicScale} from '../../packages/avfilter/src/activation/dynamic-scale.js';
import {pngEncoderFrame} from '../helpers/png-encode-cases.js';
const limits={maxFrameBytes:1048576,maxStateBytes:1048576,maxCheckpointBytes:1048576},geometry={format:'gray',width:9,height:9},timeBase={num:1n,den:25n};
it('rejects invalid slice profiles in every graph engine before acquiring frames',()=>{
 let opens=0;for(const threads of [0,-1,1.5,NaN,Infinity,2147483648,null as unknown as number]){
  expect(()=>compileVideoFilterChain('null').plan('gray',9,9,{filterThreads:threads})).toThrow('thread');expect(()=>compileVideoFilterGraph('null').plan(geometry,['gray'],{filterThreads:threads})).toThrow('thread');
  expect(()=>createReplayVideoExecution('null',[{geometry,timeBase,async *open(){opens++;yield pngEncoderFrame('gray',9,9);}}],['gray'],{...limits,maxResidentBytes:16777216,maxSourceTraversals:4},{filterThreads:threads})).toThrow('thread');
  expect(()=>createFrameActors('null',{filterThreads:threads,maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1048576,inputs:[{geometry,timeBase,frameRate:{num:25n,den:1n}}]})).toThrow('thread');
  expect(()=>createDynamicScale({filterThreads:threads,inputWidth:9,inputHeight:9,pixelFormat:'gray',width:'iw',height:'ih',numericProfile:'darwin-arm64',arithmetic:'scalar',timeBase,...limits})).toThrow('thread');
 }expect(opens).toBe(0);
});
it('captures the negotiated profile and refuses a per-frame override before source access',()=>{
 const request={filterThreads:2},plan=compileVideoFilterChain('format=rgb8').plan('gray',9,9,request);request.filterThreads=16;let touched=false;
 try{expect(plan.filterThreads).toBe(2);expect(Object.isFrozen(plan)).toBe(true);expect(()=>plan.apply({...pngEncoderFrame('gray',9,9),get planes():Uint8Array[]{touched=true;throw Error('source touched');}},{...limits,filterThreads:1})).toThrow('profile');expect(touched).toBe(false);expect(plan.frames).toBe(0n);plan.apply(pngEncoderFrame('gray',9,9),limits);expect(plan.frames).toBe(1n);}finally{plan.dispose();}
});
it('binds nondefault thread profiles into checkpoints before state adoption',()=>{
 const make=(filterThreads:number)=>compileVideoFilterChain('scale=7:11,format=rgb8').plan('gray',9,9,{filterThreads,arithmetic:'scalar'}),a=make(2),b=make(1),same=make(2),frame=pngEncoderFrame('gray',9,9);
 try{a.apply(frame,limits);const bytes=a.checkpoint(limits);expect(()=>b.restore(bytes,limits)).toThrow('Incompatible');expect(b.frames).toBe(0n);same.restore(bytes,limits);expect(same.frames).toBe(1n);expect(same.checkpoint(limits)).toEqual(bytes);}finally{a.dispose();b.dispose();same.dispose();}
});
it('keeps the legacy default checkpoint binding identical to explicit profile sixteen',()=>{
 const make=(filterThreads?:number)=>compileVideoFilterChain('format=rgb8').plan('gray',9,9,{...(filterThreads===undefined?{}:{filterThreads}),arithmetic:'scalar'}),a=make(),b=make(16),frame=pngEncoderFrame('gray',9,9);
 try{a.apply(frame,limits);b.apply(frame,limits);expect(a.checkpoint(limits)).toEqual(b.checkpoint(limits));}finally{a.dispose();b.dispose();}
});
