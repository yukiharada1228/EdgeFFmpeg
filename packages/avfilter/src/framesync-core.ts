// SPDX-License-Identifier: LGPL-2.1-or-later
// Literal incremental port of pinned libavfilter/framesync.c (framesync_advance, framesync_inject_frame,
// framesync_inject_status, framesync_sync_level_update and consume_from_fifos) with per-input sync levels and
// EXT_STOP/EXT_NULL/EXT_INFINITY extensions, as ff_framesync_init_dualinput and ff_framesync_configure set them.
// Copyright (c) 2013 Nicolas George. See ../NOTICE-PSNR-SSIM.
import type {Rational,Timestamp} from '@edge-ffmpeg/avutil';
import {synchronizationTimeBase} from './frame-sync.js';
import {rescaleTimestamp} from './timed-sync/int64.js';
import type {Event} from './timed-sync/stream.js';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n;
export type FrameSyncExtension='stop'|'null'|'infinity';
export interface FrameSyncInputLayout {readonly sync:number;readonly before:FrameSyncExtension;readonly after:FrameSyncExtension}
/** The configured per-input layout of one framesync instance (after ff_framesync_configure) and its ts_sync_mode. */
export interface FrameSyncLayout {readonly inputs:readonly FrameSyncInputLayout[];readonly tsSyncMode:'default'|'nearest'}
/** The framesync options of FRAMESYNC_DEFINE_CLASS: eof_action (repeat/endall/pass), shortest, repeatlast, ts_sync_mode. */
export interface FrameSyncOptions {readonly eofAction:'repeat'|'endall'|'pass';readonly shortest:boolean;readonly repeatlast:boolean;readonly tsSyncMode:'default'|'nearest'}
/** ff_framesync_init_dualinput followed by ff_framesync_configure's option normalization. */
export function dualInputFrameSyncLayout(options:FrameSyncOptions):FrameSyncLayout{
 let {eofAction,shortest,repeatlast}=options;
 if(!repeatlast||eofAction==='pass'){repeatlast=false;eofAction='pass';}
 if(shortest||eofAction==='endall'){shortest=true;eofAction='endall';}
 const inputs:FrameSyncInputLayout[]=[{sync:2,before:'stop',after:'infinity'},{sync:1,before:'null',after:'infinity'}];
 if(!repeatlast)inputs[1]={...inputs[1]!,after:'null',sync:0};
 if(shortest)for(const [index,input]of inputs.entries())inputs[index]={...input,after:'stop'};
 return Object.freeze({inputs:Object.freeze(inputs.map(input=>Object.freeze(input))),tsSyncMode:options.tsSyncMode});
}
/** ff_framesync_configure's time base: av_gcd_q over the inputs with a nonzero sync level; EINVAL when none has one. */
export function frameSyncTimeBase(bases:readonly Rational[],layout:FrameSyncLayout):Readonly<Rational>{
 const synced=bases.filter((_,index)=>layout.inputs[index]!.sync>0);
 if(!synced.length)throw new Error('Impossible to set time base');
 return synced.length===1?Object.freeze({num:synced[0]!.num,den:synced[0]!.den}):synchronizationTimeBase(synced);
}
export type FrameSyncResult<T>={readonly kind:'frame';readonly pts:Timestamp;readonly values:readonly (T|null)[]}|{readonly kind:'blocked';readonly request:readonly number[]}|{readonly kind:'end';readonly status:'eof';readonly rawPts:bigint|null;readonly pts:bigint|null;readonly inputErrors:readonly unknown[]};
interface Lease<T>{readonly value:T;readonly bytes:number;release():void}
/** One framesync instance driven by pull callbacks: poll runs ff_framesync_activate up to one on_event frame, an input
 * request (consume_from_fifos returning 0 with the missing inputs) or the output EOF. Values are the inputs' current frames,
 * null where an input has none (EXT_NULL before its first frame or after its end), as ff_framesync_get_frame gives them. */
export function createFrameSyncCore<T>(bases:readonly Rational[],layout:FrameSyncLayout,options:{readonly maxResidentBytes:number;readonly maxSteps:number;timestamp(value:T):Timestamp|null;retain(value:T,available:number):Lease<T>}){
 if(bases.length!==layout.inputs.length||bases.length<2)throw new Error('Invalid framesync layout');
 if(!Number.isSafeInteger(options.maxResidentBytes)||options.maxResidentBytes<1||!Number.isSafeInteger(options.maxSteps)||options.maxSteps<1)throw new Error('Invalid framesync budget');
 const timeBase=frameSyncTimeBase(bases,layout),leases=new Set<Lease<T>>(),inputErrors:unknown[]=[];
 const inputs=bases.map((base,index)=>({base:Object.freeze({num:base.num,den:base.den}),sync:layout.inputs[index]!.sync,before:layout.inputs[index]!.before,after:layout.inputs[index]!.after,state:'bof' as 'bof'|'run'|'eof',tsMode:'default' as 'default'|'nearest',frame:null as Lease<T>|null,pts:MIN,next:null as Lease<T>|null,ptsNext:MIN,haveNext:false,linkPts:null as bigint|null}));
 let resident=0,steps=0,syncLevel=Number.MAX_SAFE_INTEGER,eof=false,rawPts:bigint|null=null,outputPts:bigint|null=null,disposed=false,busy=false;
 const release=(lease:Lease<T>|null)=>{if(!lease)return;leases.delete(lease);resident-=lease.bytes;lease.release();};
 const framesyncEof=(pts:bigint|null)=>{eof=true;rawPts=pts;};
 const levelUpdate=(eofPts:bigint|null)=>{
  let level=0;for(const input of inputs)if(input.state!=='eof')level=Math.max(level,input.sync);
  if(layout.tsSyncMode==='nearest')for(const input of inputs)input.tsMode=input.sync<level?'nearest':'default';
  if(level)syncLevel=level;else framesyncEof(eofPts);
 };
 levelUpdate(null);
 const end=()=>Object.freeze({kind:'end' as const,status:'eof' as const,rawPts,pts:rawPts??outputPts,inputErrors:Object.freeze([...inputErrors])});
 return {timeBase,get residentBytes(){return resident;},get inputErrors(){return Object.freeze([...inputErrors]);},
  poll(pull:(input:number)=>Event<T>|undefined,wanted=true):FrameSyncResult<T>{
   if(disposed)throw new Error('Framesync disposed');if(busy)throw new Error('Reentrant framesync poll');busy=true;
   try{
    for(;;){
     if(eof)return end();
     if(++steps>options.maxSteps)throw new Error('Framesync work budget exceeded');
     // consume_from_fifos
     let active=0;const missing:number[]=[];
     for(const [index,input]of inputs.entries()){
      if(input.haveNext||input.state==='eof')continue;active++;const event=pull(index);if(event===undefined){missing.push(index);continue;}
      if(event.kind==='frame'){
       const stamp=options.timestamp(event.value);if(stamp&&(stamp.timeBase.num*input.base.den!==input.base.num*stamp.timeBase.den))throw new Error('Changing framesync input clock');
       const original=stamp===null||stamp.value===MIN?null:stamp.value;if(original!==null)input.linkPts=original;
       const lease=options.retain(event.value,options.maxResidentBytes-resident);if(!Number.isSafeInteger(lease.bytes)||lease.bytes<0||lease.bytes>options.maxResidentBytes-resident||leases.has(lease)){if(!leases.has(lease))lease.release();throw new Error('Framesync lease budget exceeded');}
       leases.add(lease);resident+=lease.bytes;input.next=lease;input.ptsNext=original===null?MIN:rescaleTimestamp(original,input.base,timeBase);input.haveNext=true;
      }else{
       const statusPts=event.pts===null||event.pts===MIN?null:event.pts;if(statusPts!==null)input.linkPts=statusPts;if(event.status==='error')inputErrors.push(event.error);
       // framesync_inject_status
       input.sync=0;levelUpdate(event.status==='eof'?statusPts:null);input.next=null;input.ptsNext=input.state!=='run'||input.after==='infinity'?MAX:input.pts+1n;input.haveNext=true;
      }
     }
     if(missing.length)return Object.freeze({kind:'blocked' as const,request:Object.freeze(missing.length===active&&!wanted?[]:missing)});
     if(eof)return end();
     // framesync_advance
     let pts=MAX;for(const input of inputs)if(input.haveNext&&input.ptsNext<pts)pts=input.ptsNext;
     if(pts===MAX){framesyncEof(null);return end();}
     let ready=false;
     for(const input of inputs){
      if(input.ptsNext===pts||input.tsMode==='nearest'&&input.haveNext&&input.ptsNext!==MAX&&input.pts!==MIN&&input.ptsNext-pts<pts-input.pts||input.before==='infinity'&&input.state==='bof'){
       release(input.frame);input.frame=input.next;input.pts=input.ptsNext;input.next=null;input.ptsNext=MIN;input.haveNext=false;input.state=input.frame?'run':'eof';
       if(input.sync===syncLevel&&input.frame)ready=true;
       if(input.state==='eof'&&input.after==='stop')framesyncEof(null);
      }
     }
     if(eof)return end();
     if(ready&&inputs.some(input=>input.state==='bof'&&input.before==='stop'))ready=false;
     if(ready){outputPts=pts===MIN?MIN+1n:pts;return Object.freeze({kind:'frame' as const,pts:Object.freeze({value:pts,timeBase}),values:Object.freeze(inputs.map(input=>input.frame?input.frame.value:null))});}
    }
   }finally{busy=false;}
  },
  dispose(){if(disposed)return;disposed=true;const errors:unknown[]=[];for(const lease of leases)try{lease.release();}catch(error){errors.push(error);}leases.clear();resident=0;for(const input of inputs){input.frame=null;input.next=null;}if(errors.length)throw errors[0];}
 };
}
/** Drives a framesync core from async event sources (one pending event per input), for pull executors. */
export async function* frameSyncEvents<T>(core:ReturnType<typeof createFrameSyncCore<T>>,sources:readonly AsyncIterator<Event<T>>[],signal?:AbortSignal):AsyncGenerator<FrameSyncResult<T>&{kind:'frame'|'end'}>{
 const pending:(Event<T>|undefined)[]=sources.map(()=>undefined),done=sources.map(()=>false);
 for(;;){
  signal?.throwIfAborted();
  const result=core.poll(index=>{const event=pending[index];pending[index]=undefined;return event;});
  if(result.kind==='blocked'){
   if(!result.request.length)throw new Error('Framesync blocked without a request');
   for(const index of result.request){if(done[index])throw new Error('Framesync input ended without a terminal status');const next=await sources[index]!.next();signal?.throwIfAborted();if(next.done){done[index]=true;throw new Error('Missing explicit framesync input status');}pending[index]=next.value;}
   continue;
  }
  yield result;if(result.kind==='end')return;
 }
}
