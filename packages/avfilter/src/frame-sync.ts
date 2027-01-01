// SPDX-License-Identifier: LGPL-2.1-or-later
// State transitions and time-base selection adapt pinned libavfilter/framesync.c
// Copyright (c) 2013 Nicolas George; av_gcd_q from libavutil/rational.c,
// Copyright (c) 2003 Michael Niedermayer <michaelni@gmx.at>.
import {rescale} from '@edge-ffmpeg/avutil';
import type {Rational,Timestamp} from '@edge-ffmpeg/avutil';
import {checkJoinSync,joinSyncTimeBase,stackJoinSync} from './join-sync.js';
import type {VideoJoinSync,VideoJoinInputSync} from './join-sync.js';
const MAX=(1n<<63n)-1n,MIN=-(1n<<63n);
const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
export function synchronizationTimeBase(bases:readonly Rational[]):Readonly<Rational>{
 if(bases.length<2||bases.length>32)throw new Error('Synchronization requires 2..32 inputs');
 const declared=bases.map(base=>{if(typeof base.num!=='bigint'||typeof base.den!=='bigint'||base.num<=0n||base.den<=0n||base.num>2147483647n||base.den>2147483647n)throw new Error('Unsupported synchronization time base');return {num:base.num,den:base.den};});
 let value=declared[0]!;for(const next of declared.slice(1)){const denominator=value.den/gcd(value.den,next.den)*next.den;value=denominator<500000n?{num:gcd(value.num,next.num),den:denominator}:{num:1n,den:1000000n};}
 return Object.freeze(value);
}
export interface SynchronizationLease<T>{readonly value:T;readonly bytes:number;release():void}
export interface SynchronizationSource<T>{readonly frames:AsyncIterable<T>;readonly timeBase:Rational}
/** sync: per-input FFFrameSyncIn settings (join-sync.ts); absent is vf_stack's with shortest. */
export interface SynchronizationOptions<T>{readonly shortest?:boolean;readonly sync?:VideoJoinSync;readonly maxPendingFrames:number;readonly maxResidentBytes:number;readonly signal?:AbortSignal;timestamp(frame:T):Timestamp|null;retain(frame:T,availableBytes:number):SynchronizationLease<T>}
interface Held<T>{lease:SynchronizationLease<T>;pts:bigint}
interface Input<T>{iterator:AsyncIterator<T>;base:Rational;settings:VideoJoinInputSync;sync:number;state:'bof'|'run'|'eof';current:Held<T>|null;next:Held<T>|{lease:null;pts:bigint}|null;done:boolean}
/** Bounded, cooperative framesync.c consume/advance loop over finite sources. An exhausted source is its EOF status
 * (framesync_inject_status): it leaves the sync level at once, and its EOF takes effect at the extrapolated pts. An event
 * is emitted when an input at the current sync level advances to a frame while no EXT_STOP input is before its first
 * frame; inputs without a current frame (EXT_NULL) are null in the event. retain must reserve before allocation and
 * release exactly once; input payload ownership is delegated explicitly rather than assuming that an async producer
 * never reuses storage. V is T, or T|null when options.sync has EXT_NULL inputs.
 */
export function synchronizeFrames<T,V extends T|null=T>(sources:readonly SynchronizationSource<T>[],options:SynchronizationOptions<T>):AsyncIterable<{readonly pts:Timestamp;readonly frames:readonly V[]}>{
 const descriptors=Object.freeze(sources.map(source=>Object.freeze({...source}))),bases=descriptors.map(source=>Object.freeze({...source.timeBase})),snapshot={...options};
 if(descriptors.length<2||descriptors.length>32)throw new Error('Synchronization requires 2..32 inputs');
 const profile=checkJoinSync(snapshot.sync??stackJoinSync(descriptors.length,snapshot.shortest===true),descriptors.length),timeBase=joinSyncTimeBase(profile,bases);
 if(typeof snapshot.timestamp!=='function'||typeof snapshot.retain!=='function')throw new Error('Missing synchronization ownership callbacks');
 if(!Number.isSafeInteger(snapshot.maxPendingFrames)||snapshot.maxPendingFrames<2*descriptors.length||!Number.isSafeInteger(snapshot.maxResidentBytes)||snapshot.maxResidentBytes<1)throw new Error('Invalid synchronization budget');
 return {async *[Symbol.asyncIterator](){
  snapshot.signal?.throwIfAborted();const inputs:Input<T>[]=[],leases=new Set<SynchronizationLease<T>>();let resident=0,primary=false,level=0;
  const release=(held:Held<T>|null)=>{if(held){leases.delete(held.lease);resident-=held.lease.bytes;held.lease.release();}};
  // framesync_sync_level_update: the highest sync level among inputs not at EOF; zero ends the output.
  const updateLevel=()=>{level=inputs.reduce((value,input)=>input.state!=='eof'&&input.sync>value?input.sync:value,0);};
  const next=async(input:Input<T>)=>{
   if(input.next||input.state==='eof')return;snapshot.signal?.throwIfAborted();const item=await input.iterator.next();snapshot.signal?.throwIfAborted();
   if(item.done){input.done=true;input.sync=0;updateLevel();input.next={lease:null,pts:input.state!=='run'||input.settings.after==='infinity'?MAX:input.current!.pts+1n};return;}
   const stamp=snapshot.timestamp(item.value);if(stamp&&(typeof stamp.value!=='bigint'||stamp.value<MIN||stamp.value>=MAX||typeof stamp.timeBase.num!=='bigint'||typeof stamp.timeBase.den!=='bigint'||stamp.timeBase.num<=0n||stamp.timeBase.den<=0n||stamp.timeBase.num*input.base.den!==input.base.num*stamp.timeBase.den))throw new Error('Invalid or changing synchronization timestamp');
   // Native AV_ROUND_PASS_MINMAX preserves AV_NOPTS through synchronization.
   const pts=!stamp||stamp.value===MIN?MIN:rescale(stamp.value,input.base,timeBase);if(pts<MIN||pts>=MAX)throw new Error('Synchronization timestamp exceeds signed64 domain');
   const available=snapshot.maxResidentBytes-resident,lease=snapshot.retain(item.value,available);
   if(!Number.isSafeInteger(lease.bytes)||lease.bytes<0||lease.bytes>available||leases.has(lease)){if(!leases.has(lease))lease.release();throw new Error('Invalid synchronization lease or resident budget');}
   leases.add(lease);resident+=lease.bytes;input.next={lease,pts};
  };
  try{
   for(const [index,source]of descriptors.entries()){const settings=profile.inputs[index]!;inputs.push({iterator:source.frames[Symbol.asyncIterator](),base:bases[index]!,settings,sync:settings.sync,state:'bof',current:null,next:null,done:false});}
   updateLevel();
   for(;;){
    snapshot.signal?.throwIfAborted();for(const input of inputs){await next(input);if(!level)return;}
    // An EXT_STOP source without a first frame never leaves BOF: no event can follow.
    if(inputs.some(input=>input.settings.before==='stop'&&input.state==='bof'&&input.next?.lease===null))return;
    const event=inputs.reduce((pts,input)=>input.next&&input.next.pts<pts?input.next.pts:pts,MAX);if(event===MAX)return;
    let ready=false,ended=false;
    for(const input of inputs)if(input.next?.pts===event){
     const old=input.current,arrived=input.next;input.next=null;input.current=arrived.lease?{lease:arrived.lease,pts:arrived.pts}:null;release(old);input.state=arrived.lease?'run':'eof';
     if(arrived.lease&&input.sync===level)ready=true;if(input.state==='eof'&&input.settings.after==='stop')ended=true;
    }
    if(ended)return;
    if(!ready||inputs.some(input=>input.state==='bof'&&input.settings.before==='stop'))continue;
    // All selected current frames are held until subsequent advancement. Consumers
    // borrow them only until their next iterator request; callers retain explicitly.
    yield Object.freeze({pts:Object.freeze({value:event,timeBase}),frames:Object.freeze(inputs.map(input=>(input.current?input.current.lease.value:null) as V))});
   }
  }catch(error){primary=true;throw error;}
  finally{
   let cleanup:unknown;for(const lease of leases)try{lease.release();}catch(error){cleanup??=error;}leases.clear();resident=0;
   for(const input of inputs)if(!input.done)try{await input.iterator.return?.();}catch(error){cleanup??=error;}
   if(!primary&&cleanup!==undefined)throw cleanup;
  }
 }};
}
/** One input of the general framesync port: its frames, time base and framesync parameters. */
export interface FramesyncSource<T> extends SynchronizationSource<T>{readonly sync:number;readonly before:'stop'|'null'|'infinity';readonly after:'stop'|'null'|'infinity'}
/** The gcd time base of the inputs with a nonzero sync level (ff_framesync_configure). */
export function framesyncTimeBase(sources:readonly {readonly timeBase:Rational;readonly sync:number}[]):Readonly<Rational>{
 const bases=sources.filter(source=>source.sync>0).map(source=>source.timeBase);
 if(!bases.length)throw new Error('Impossible to set time base');
 return bases.length===1?Object.freeze({num:bases[0]!.num,den:bases[0]!.den}):synchronizationTimeBase(bases);
}
/**
 * The framesync.c state machine for filters that configure their own input parameters (ff_framesync_init_dualinput and
 * the paletteuse overrides), with opt_repeatlast set, opt_shortest clear and the default ts_sync_mode: consume_from_fifos
 * waits for every active input, framesync_advance selects the next timestamp, EXT_INFINITY before the first frame takes
 * it at once, events fire on inputs at the current sync level and EOF lowers the level. Each event gives the framesync
 * timestamp (in the gcd time base) and the current frame of every input (null when the input has none). Inputs listed
 * in take are fetched as ff_framesync_get_frame(get=1) does: the current frame is released after the event unless another
 * synchronized input may still need it.
 */
export function framesyncFrames<T>(sources:readonly FramesyncSource<T>[],options:Omit<SynchronizationOptions<T>,'shortest'|'maxPendingFrames'>&{readonly take?:readonly number[]}):AsyncIterable<{readonly pts:Timestamp;readonly frames:readonly (T|null)[]}>{
 const descriptors=Object.freeze(sources.map(source=>Object.freeze({...source}))),snapshot={...options},take=new Set(options.take??[]);
 if(descriptors.length<2||descriptors.length>32)throw new Error('Synchronization requires 2..32 inputs');
 const timeBase=framesyncTimeBase(descriptors);
 if(typeof snapshot.timestamp!=='function'||typeof snapshot.retain!=='function'||!Number.isSafeInteger(snapshot.maxResidentBytes)||snapshot.maxResidentBytes<1)throw new Error('Invalid synchronization budget');
 return {async *[Symbol.asyncIterator](){
  snapshot.signal?.throwIfAborted();
  interface State {iterator:AsyncIterator<T>;readonly base:Rational;done:boolean;frame:SynchronizationLease<T>|null;pts:bigint;next:SynchronizationLease<T>|null;ptsNext:bigint;haveNext:boolean;state:'bof'|'run'|'eof';sync:number;readonly before:FramesyncSource<T>['before'];readonly after:FramesyncSource<T>['after']}
  const inputs:State[]=[],leases=new Set<SynchronizationLease<T>>();let resident=0,primary=false,eof=false,frameReady=false,syncLevel=Number.MAX_SAFE_INTEGER,pts=MIN;
  const drop=(lease:SynchronizationLease<T>|null)=>{if(lease&&leases.delete(lease)){resident-=lease.bytes;lease.release();}};
  // framesync_sync_level_update: no remaining level ends the output.
  const levelUpdate=()=>{let level=0;for(const input of inputs)if(input.state!=='eof')level=Math.max(level,input.sync);if(level)syncLevel=level;else{eof=true;frameReady=false;}};
  try{
   for(const source of descriptors)inputs.push({iterator:source.frames[Symbol.asyncIterator](),base:Object.freeze({...source.timeBase}),done:false,frame:null,pts:MIN,next:null,ptsNext:MIN,haveNext:false,state:'bof',sync:source.sync,before:source.before,after:source.after});
   levelUpdate();
   while(!eof){
    while(!(frameReady||eof)){
     // consume_from_fifos: every active input without a next frame is read before advancing.
     for(const input of inputs){
      if(input.haveNext||input.state==='eof')continue;
      snapshot.signal?.throwIfAborted();const item=await input.iterator.next();snapshot.signal?.throwIfAborted();
      if(item.done){
       // framesync_inject_status
       input.done=true;input.sync=0;levelUpdate();input.next=null;
       input.ptsNext=input.state!=='run'||input.after==='infinity'?MAX:input.pts+1n;input.haveNext=true;continue;
      }
      // framesync_inject_frame: AV_ROUND_NEAR_INF | AV_ROUND_PASS_MINMAX into the framesync time base.
      const stamp=snapshot.timestamp(item.value),value=!stamp||stamp.value===MIN?MIN:rescale(stamp.value,input.base,timeBase);
      const available=snapshot.maxResidentBytes-resident,lease=snapshot.retain(item.value,available);
      if(!Number.isSafeInteger(lease.bytes)||lease.bytes<0||lease.bytes>available||leases.has(lease)){if(!leases.has(lease))lease.release();throw new Error('Invalid synchronization lease or resident budget');}
      leases.add(lease);resident+=lease.bytes;input.next=lease;input.ptsNext=value;input.haveNext=true;
     }
     let next=MAX;for(const input of inputs)if(input.haveNext&&input.ptsNext<next)next=input.ptsNext;
     if(next===MAX){eof=true;frameReady=false;break;}
     for(const input of inputs){
      if(input.ptsNext===next||input.before==='infinity'&&input.state==='bof'){
       drop(input.frame);input.frame=input.next;input.pts=input.ptsNext;input.next=null;input.ptsNext=MIN;input.haveNext=false;
       input.state=input.frame?'run':'eof';
       if(input.sync===syncLevel&&input.frame)frameReady=true;
       if(input.state==='eof'&&input.after==='stop'){eof=true;frameReady=false;}
      }
     }
     if(frameReady)for(const input of inputs)if(input.state==='bof'&&input.before==='stop')frameReady=false;
     pts=next;
    }
    if(eof||!frameReady)break;
    frameReady=false;
    const frames=inputs.map(input=>input.frame?.value??null);
    // ff_framesync_get_frame(get=1): the frame is kept only while another synchronized input may outlast it.
    const taken:SynchronizationLease<T>[]=[];
    for(const [index,input]of inputs.entries()){
     if(!take.has(index)||!input.frame)continue;
     const until=input.haveNext?input.ptsNext:MAX;
     if(!inputs.some((other,i)=>i!==index&&other.sync&&(!other.haveNext||other.ptsNext<until))){taken.push(input.frame);input.frame=null;}
    }
    // Borrowed frames stay valid until the consumer's next request.
    yield Object.freeze({pts:Object.freeze({value:pts,timeBase}),frames:Object.freeze(frames)});
    for(const lease of taken)drop(lease);
   }
  }catch(error){primary=true;throw error;}
  finally{
   let cleanup:unknown;for(const lease of leases)try{lease.release();}catch(error){cleanup??=error;}leases.clear();resident=0;
   for(const input of inputs)if(!input.done)try{await input.iterator.return?.();}catch(error){cleanup??=error;}
   if(!primary&&cleanup!==undefined)throw cleanup;
  }
 }};
}
