import {describe,expect,it} from 'vitest';
import {createYadifConverter,parseYadifOptions,yadifClock,yadifGeometry,yadifFilterRow,yadifFilterPlanes,yadifPixelFormats,videoOperator,chainOnlyVideoOperator,supportsVideoPath,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {YadifSettings,VideoRateOutput,BufferedRateConverter} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
const tb={num:1n,den:10n},fr={num:10n,den:1n},EOF=-541478725;
const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('no failure');};
/** Deterministic pseudo-random samples (LCG) so failures reproduce. */
function samples(count:number,seed:number,max:number):number[]{let state=seed>>>0;return Array.from({length:count},()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%(max+1);});}
/**
 * Independent restatement of vf_yadif.c for one row: the FILTER macro as written (CHECK(-1) nesting CHECK(-2), CHECK(1)
 * nesting CHECK(2), the mode&2 guard, the final clamp), applied over the exact ranges filter_slice hands to filter_line_c
 * (x from 3, w - edge samples, edge = 3 + MAX_ALIGN/df - 1) and filter_edges (FILTER(0, min(3,w), 0), FILTER(offset, w-3, 1),
 * FILTER(max(offset, w-3), w, 0) with offset = max(w - (MAX_ALIGN/df - 1), 3)). at(frame, x, dy) reads row y + dy.
 */
function naiveRow(at:(frame:'prev'|'cur'|'next',x:number,row:number)=>number,w:number,prefs:number,mrefs:number,parity:number,mode:number,df:1|2):number[]{
 const out=Array<number>(w).fill(-1);
 const filter=(start:number,end:number,notEdge:boolean)=>{
  for(let x=start;x<end;x++){
   const prev2=(dx:number,r:number)=>parity?at('prev',x+dx,r):at('cur',x+dx,r),next2=(dx:number,r:number)=>parity?at('cur',x+dx,r):at('next',x+dx,r);
   const cur=(dx:number,r:number)=>at('cur',x+dx,r);
   const c=cur(0,mrefs),d=(prev2(0,0)+next2(0,0))>>1,e=cur(0,prefs);
   const t0=Math.abs(prev2(0,0)-next2(0,0)),t1=(Math.abs(at('prev',x,mrefs)-c)+Math.abs(at('prev',x,prefs)-e))>>1,t2=(Math.abs(at('next',x,mrefs)-c)+Math.abs(at('next',x,prefs)-e))>>1;
   let diff=Math.max(t0>>1,t1,t2),spatialPred=(c+e)>>1;
   if(notEdge){
    let spatialScore=Math.abs(cur(-1,mrefs)-cur(-1,prefs))+Math.abs(c-e)+Math.abs(cur(1,mrefs)-cur(1,prefs))-1;
    const check=(j:number)=>{const score=Math.abs(cur(-1+j,mrefs)-cur(-1-j,prefs))+Math.abs(cur(j,mrefs)-cur(-j,prefs))+Math.abs(cur(1+j,mrefs)-cur(1-j,prefs));if(score<spatialScore){spatialScore=score;spatialPred=(cur(j,mrefs)+cur(-j,prefs))>>1;return true;}return false;};
    if(check(-1))check(-2);
    if(check(1))check(2);
   }
   if(!(mode&2)){
    const b=(prev2(0,2*mrefs)+next2(0,2*mrefs))>>1,f=(prev2(0,2*prefs)+next2(0,2*prefs))>>1;
    const max=Math.max(d-e,d-c,Math.min(b-c,f-e)),min=Math.min(d-e,d-c,Math.max(b-c,f-e));
    diff=Math.max(diff,min,-max);
   }
   if(spatialPred>d+diff)spatialPred=d+diff;else if(spatialPred<d-diff)spatialPred=d-diff;
   out[x]=spatialPred;
  }
 };
 const align=8/df,edge=3+align-1;
 filter(3,3+(w-edge),true);
 filter(0,Math.min(3,w),false);
 let offset=Math.max(w-(align-1),3);
 filter(offset,w-3,true);
 offset=Math.max(offset,w-3);
 filter(offset,w,false);
 return out;
}
type Plane={readonly w:number;readonly h:number;readonly data:number[]};
/** filter(): rows with (y ^ parity) & 1 restated with naiveRow (mode 2 on rows 1 and h-2, mirrored refs at the edges), others copied. */
function naivePlane(prev:Plane,cur:Plane,next:Plane,parity:number,tff:number,mode:number,df:1|2):number[]{
 const {w,h}=cur,out:number[]=[];
 for(let y=0;y<h;y++){
  if((y^parity)&1){
   const prefs=y+1<h?1:-1,mrefs=y?-1:1,rowMode=y===1||y+2===h?2:mode;
   const at=(frame:'prev'|'cur'|'next',x:number,row:number)=>{const plane=frame==='prev'?prev:frame==='cur'?cur:next,yy=y+row;if(x<0||x>=w||yy<0||yy>=h)throw new Error(`read outside the plane at ${x},${yy}`);return plane.data[yy*w+x]!;};
   out.push(...naiveRow(at,w,prefs,mrefs,parity^tff,rowMode,df));
  }else out.push(...cur.data.slice(y*w,(y+1)*w));
 }
 return out;
}
const gray=(w:number,h:number,seed:number,pts=0n):VideoFrameData=>({width:w,height:h,pixelFormat:'gray',planes:[Uint8Array.from(samples(w*h,seed,255))],linesizes:[w],pts:{value:pts,timeBase:tb},metadata:{}});
const plane=(frame:VideoFrameData,index=0,w=frame.width,h=frame.height):Plane=>({w,h,data:Array.from({length:w*h},(_,k)=>frame.planes[index]![Math.floor(k/w)*frame.linesizes[index]!+k%w]!)});
describe('yadif filter kernel',()=>{
 it('matches the restated FILTER macro over the filter_line_c and filter_edges ranges at both depths',()=>{
  let rows=0;
  for(const df of [1,2] as const)for(const w of [1,2,3,4,5,6,7,8,9,10,11,12,13,17,32])for(const [seed,parity,mode] of [[1,0,0],[2,1,0],[3,0,2],[4,1,2],[5,0,1],[6,1,3]] as const)for(const [prefs,mrefs] of [[1,-1],[1,1],[-1,-1]] as const){
   const max=df===1?255:65535,height=5,y=2,frames={prev:samples(w*height,seed*7+w,max),cur:samples(w*height,seed*11+w,max),next:samples(w*height,seed*13+w,max)};
   // Mode 2 rows never read two rows away; keep the restated reads inside the 5-row planes.
   const at=(frame:'prev'|'cur'|'next',x:number,row:number)=>{if(x<0||x>=w)throw new Error('column outside the row');return frames[frame][(y+row)*w+x]!;};
   const expected=naiveRow(at,w,prefs,mrefs,parity,mode,df);
   const Samples=df===1?Uint8Array:Uint16Array,dst=new Samples(w*height),p=Samples.from(frames.prev),c=Samples.from(frames.cur),n=Samples.from(frames.next);
   yadifFilterRow(dst,y*w,p,y*w,c,y*w,n,y*w,w,prefs*w,mrefs*w,parity,mode);
   expect(Array.from(dst.subarray(y*w,(y+1)*w)),`df ${df} w ${w} seed ${seed}`).toEqual(expected);rows++;
  }
  expect(rows).toBe(2*15*6*3);
 });
 it('deinterlaces every plane of the eight-bit storages like the restated filter, with unequal strides',()=>{
  let cases=0;
  for(const [format,w,h] of [['gray',3,3],['gray',16,12],['yuv420p',7,5],['yuv420p',3,3],['yuv422p',13,9],['yuv444p',10,4],['yuva420p',9,7],['gbrp',12,6],['yuvj420p',11,8]] as const){
   const chroma=(index:number)=>index===1||index===2?{w:format==='yuv444p'||format==='gbrp'?w:Math.ceil(w/2),h:format.startsWith('yuv42')&&format!=='yuv422p'||format==='yuva420p'||format==='yuvj420p'?Math.ceil(h/2):h}:{w,h};
   const count=format==='gray'?1:format==='yuva420p'?4:3;
   const make=(seed:number,pad:number):VideoFrameData=>{const planes:Uint8Array[]=[],linesizes:number[]=[];for(let i=0;i<count;i++){const size=chroma(i),stride=size.w+pad,data=new Uint8Array(stride*size.h);const values=samples(size.w*size.h,seed+i,255);for(let y=0;y<size.h;y++)for(let x=0;x<size.w;x++)data[y*stride+x]=values[y*size.w+x]!;planes.push(data);linesizes.push(stride);}return {width:w,height:h,pixelFormat:format,planes,linesizes,pts:null,metadata:{}};};
   const prev=make(100,0),cur=make(200,3),next=make(300,1);
   for(const [parity,tff,mode] of [[0,1,0],[1,1,0],[1,0,1],[0,0,2],[1,1,3]] as const){
    const out=yadifFilterPlanes(prev,cur,next,parity,tff,mode,1<<20);
    expect(out.pixelFormat).toBe(format);
    for(let i=0;i<count;i++){
     const size=chroma(i),expected=naivePlane(plane(prev,i,size.w,size.h),plane(cur,i,size.w,size.h),plane(next,i,size.w,size.h),parity,tff,mode,1);
     expect(Array.from(plane(out,i,size.w,size.h).data),`${format} ${w}x${h} plane ${i} parity ${parity} tff ${tff} mode ${mode}`).toEqual(expected);
    }
    cases++;
   }
  }
  expect(cases).toBe(45);
 });
 it('refuses layouts without storage, size changes and the allocation bound',()=>{
  const frame=gray(8,6,1);
  expect(failure(()=>yadifFilterPlanes(frame,frame,frame,0,1,0,10)).diagnostic).toBe('resource-budget');
  expect(failure(()=>yadifFilterPlanes(frame,frame,gray(8,7,2),0,1,0,1<<20))).toEqual({message:'yadif of frames whose size or format changes is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
  const rgb:VideoFrameData={width:4,height:4,pixelFormat:'rgb24',planes:[new Uint8Array(48)],linesizes:[12],pts:null,metadata:{}};
  expect(failure(()=>yadifFilterPlanes(rgb,rgb,rgb,0,1,0,1<<20))).toEqual({message:'yadif in pixel format rgb24 is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
  expect(()=>yadifFilterPlanes({...frame,planes:[new Uint8Array(3)]},frame,frame,0,1,0,1<<20)).toThrow('Invalid yadif plane stride or storage');
 });
});
describe('yadif options and configuration',()=>{
 const defaults:YadifSettings={mode:0,parity:-1,deint:0};
 it('parses ff_yadif_options positionally and by name with unit constants, rounding and overrides',()=>{
  expect(parseYadifOptions(null)).toEqual(defaults);expect(parseYadifOptions('')).toEqual(defaults);
  expect(parseYadifOptions('1')).toEqual({...defaults,mode:1});
  expect(parseYadifOptions('send_field:bff:interlaced')).toEqual({mode:1,parity:1,deint:1});
  expect(parseYadifOptions('mode=send_field:parity=bff')).toEqual({mode:1,parity:1,deint:0});
  expect(parseYadifOptions('deint=interlaced')).toEqual({...defaults,deint:1});
  expect(parseYadifOptions(' mode = 2.5 : parity = tff : mode = 2.6 ')).toEqual({mode:3,parity:0,deint:0});
  expect(parseYadifOptions('mode=default:parity=max:deint=min')).toEqual({mode:0,parity:1,deint:0});
  expect(parseYadifOptions('mode=max:parity=min:deint=all')).toEqual({mode:3,parity:-1,deint:0});
  expect(parseYadifOptions('mode=none:parity=auto:deint=+1e0')).toEqual({mode:0,parity:-1,deint:1});
  expect(parseYadifOptions('mode=-0:parity=-0.5:deint=0.5')).toEqual({mode:0,parity:0,deint:0});
  expect(parseYadifOptions('deint=a ll:parity=a uto')).toEqual({...defaults,deint:0,parity:-1});
 });
 it('keeps the Native statuses and refuses what is not implemented',()=>{
  const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'yadif': ${reason}`;
  for(const [args,name] of [['mode=4','mode'],['mode=-0.5','mode'],['mode=3.4','mode'],['parity=-2','parity'],['parity=inf','parity'],['deint=1.5','deint'],['all','mode'],['mode=a ll','mode']] as const)expect(failure(()=>parseYadifOptions(args)),args).toEqual({message:applying(name,'Result too large'),exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['mode=bad','mode'],['mode=','mode'],['parity=nan','parity'],['tff','mode'],['deint=send_field','deint']] as const)expect(failure(()=>parseYadifOptions(args)),args).toEqual({message:applying(name,'Invalid argument'),exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseYadifOptions('foo=1'))).toEqual({message:applying('foo','Option not found'),exitCode:8,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseYadifOptions('1:0:1:4'))).toEqual({message:"No option name near '4'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseYadifOptions('parity=1:0'))).toEqual({message:"No option name near '0'",exitCode:234,diagnostic:'invalid-arguments'});
  for(const args of ['enable=1','threads=2','thread_type=slice',"mode=\\'1\\'",'/mode=file','mode=send_field+1','mode=1+1'])expect(failure(()=>parseYadifOptions(args)).diagnostic,args).toBe('unsupported-filter');
 });
 it('halves the time base, doubles the send_field frame rate and falls back to multiplier 1 like config_output',()=>{
  expect(yadifClock(defaults,{timeBase:tb,frameRate:fr})).toEqual({timeBase:{num:1n,den:20n},frameRate:fr,ptsMultiplier:2});
  expect(yadifClock({...defaults,mode:1},{timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}})).toEqual({timeBase:{num:1001n,den:60000n},frameRate:{num:60000n,den:1001n},ptsMultiplier:2});
  expect(yadifClock({...defaults,mode:3},{timeBase:{num:2n,den:7n},frameRate:{num:7n,den:3n}})).toEqual({timeBase:{num:1n,den:7n},frameRate:{num:14n,den:3n},ptsMultiplier:2});
  expect(yadifClock({...defaults,mode:1},{timeBase:{num:1n,den:2147483647n},frameRate:fr})).toEqual({timeBase:{num:1n,den:2147483647n},frameRate:{num:20n,den:1n},ptsMultiplier:1});
  expect(failure(()=>yadifClock({...defaults,mode:1},{timeBase:tb,frameRate:{num:1n,den:0n}})).diagnostic).toBe('unsupported-filter');
  expect(failure(()=>yadifClock(defaults,{timeBase:{num:0n,den:1n},frameRate:fr})).diagnostic).toBe('unsupported-filter');
  expect(yadifGeometry(3,3)).toEqual({width:3,height:3});
  for(const [w,h] of [[2,12],[16,2],[1,1]] as const)expect(failure(()=>yadifGeometry(w,h))).toEqual({message:'Video of less than 3 columns or lines is not supported',exitCode:234,diagnostic:'invalid-arguments'});
 });
 it('registers yadif as a chain-only rate operator on the actor and timed paths with the vf_yadif.c format list',()=>{
  const op=videoOperator('yadif')!;
  expect([op.role,op.chainOnly,op.refusesCommands,[...op.paths]]).toEqual(['rate',true,true,['actor','timed']]);
  expect(chainOnlyVideoOperator('yadif')).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('yadif',path)).toBe(false);
  expect(yadifPixelFormats.length).toBe(37);expect(yadifPixelFormats.slice(0,8)).toEqual(['yuv420p','yuv422p','yuv444p','yuv410p','yuv411p','yuv440p','gray','gray16le']);
  expect(()=>op.validate!('gbrp',{name:'yadif',settings:defaults} as never)).not.toThrow();
  expect(failure(()=>op.validate!('yuv410p',{name:'yadif',settings:defaults} as never))).toEqual({message:'yadif in pixel format yuv410p is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
 });
});
type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint;readonly interlaced?:boolean;readonly tff?:boolean};
const converterOptions=(released:number[]=[],interlaced=false)=>({video:(f:Frame)=>f.video,duration:(f:Frame)=>f.duration,bytes:(f:Frame)=>f.video.planes[0]!.length,release:(f:Frame)=>{released.push(f.id);},interlaced:(f:Frame)=>interlaced||f.interlaced===true,topFieldFirst:(f:Frame)=>f.tff===true,maxFrameBytes:1<<20});
/** Independent restatement of yadif_common.c over a finite progressive input: frame i is deinterlaced with prev = frame i-1
 * (frame 0 for the first) and next = frame i+1 (the last frame again at EOF, stamped 2*p[n-1] - p[n-2], or p[0] alone); the
 * first field has pts 2p and duration 2d (d in send_field), the second field pts p + next pts and duration d; deint=interlaced
 * passes every progressive frame with pts 2p and duration 2d. The status is twice the EOF timestamp. */
function naiveYadif(settings:YadifSettings,frames:readonly Frame[],pts:readonly bigint[],statusPts:bigint){
 const out:{pixels:number[];pts:bigint;duration:bigint}[]=[],n=frames.length,tff=settings.parity===-1?1:settings.parity^1;
 for(let i=0;i<n;i++){
  const cur=frames[i]!,prev=frames[Math.max(i-1,0)]!,next=frames[Math.min(i+1,n-1)]!,nextPts=i+1<n?pts[i+1]!:n>1?2n*pts[n-1]!-pts[n-2]!:pts[0]!;
  if(settings.deint){out.push({pixels:plane(cur.video).data,pts:2n*pts[i]!,duration:2n*cur.duration});continue;}
  const field=(parity:number)=>naivePlane(plane(prev.video),plane(cur.video),plane(next.video),parity,tff,settings.mode,1);
  out.push({pixels:field(tff^1),pts:2n*pts[i]!,duration:settings.mode&1?cur.duration:2n*cur.duration});
  if(settings.mode&1)out.push({pixels:field(tff),pts:pts[i]!+nextPts,duration:cur.duration});
 }
 return {out,status:2n*statusPts};
}
const listed=(output:VideoRateOutput<Frame>)=>({pixels:Array.from(output.generated!.planes[0]!),pts:output.pts,duration:output.duration as bigint});
function drive(converter:BufferedRateConverter<Frame>,frames:readonly Frame[],pts:readonly bigint[],statusPts:bigint|null){
 const out:ReturnType<typeof listed>[]=[];for(const [index,frame]of frames.entries())for(const output of converter.push(frame,pts[index]!))out.push(listed(output));
 const end=converter.end(statusPts);for(const output of end.frames)out.push(listed(output));
 return {out,status:end.statusPts};
}
describe('yadif converter',()=>{
 const input={timeBase:tb,frameRate:fr};
 it('buffers prev/cur/next, duplicates the last frame at EOF and stamps fields like the restated yadif_common.c',()=>{
  let runs=0;
  for(const settings of [{mode:0,parity:-1,deint:0},{mode:1,parity:-1,deint:0},{mode:1,parity:1,deint:0},{mode:2,parity:0,deint:0},{mode:3,parity:1,deint:0},{mode:0,parity:-1,deint:1},{mode:1,parity:1,deint:1}] as YadifSettings[])for(const count of [1,2,3,6]){
   const pts=Array.from({length:count},(_,k)=>BigInt(3*k+(k%2))),frames=pts.map((value,k)=>({id:k,video:gray(9,7,k*31+count,value),duration:BigInt(1+k%3)}));
   const released:number[]=[],converter=createYadifConverter<Frame>(settings,input,converterOptions(released));
   const statusPts=pts.at(-1)!+1n,actual=drive(converter,frames,pts,statusPts),expected=naiveYadif(settings,frames,pts,statusPts);
   expect(actual,`${JSON.stringify(settings)} ${count}`).toEqual(expected);
   // cur and its EOF clone next (plus prev, which a deint=interlaced pass frees) stay held until uninit (dispose); every other
   // frame was released as it left prev/cur/next. The arriving frame is held before filter_frame frees the old prev.
   expect(converter.retainedFrames).toBe(settings.deint||count===1?1:2);expect(converter.peakRetainedFrames).toBeLessThanOrEqual(4);
   converter.dispose();expect(converter.retainedFrames).toBe(0);expect(released.sort((a,b)=>a-b)).toEqual(pts.map((_,k)=>k));runs++;
  }
  expect(runs).toBe(28);
 });
 it('ends with EOF alone on an empty input and rescales the last frame pts when EOF carries none',()=>{
  const empty=createYadifConverter<Frame>({mode:1,parity:-1,deint:0},input,converterOptions());
  expect(drive(empty,[],[],7n)).toEqual({out:[],status:14n});
  const none=createYadifConverter<Frame>({mode:0,parity:-1,deint:0},input,converterOptions());
  expect(drive(none,[],[],null)).toEqual({out:[],status:null});
  const last=createYadifConverter<Frame>({mode:0,parity:-1,deint:0},input,converterOptions());
  expect(drive(last,[{id:0,video:gray(4,4,1),duration:1n},{id:1,video:gray(4,4,2),duration:1n}],[0n,5n],null).status).toBe(10n);
 });
 it('halves the second-field pts and durations when the time base cannot be halved',()=>{
  const converter=createYadifConverter<Frame>({mode:1,parity:0,deint:0},{timeBase:{num:1n,den:2147483647n},frameRate:fr},converterOptions());
  const frames=[0,1,2].map(k=>({id:k,video:gray(5,5,k),duration:4n}));
  const actual=drive(converter,frames,[0n,10n,21n],30n);
  expect(actual.out.map(({pts,duration})=>[pts,duration])).toEqual([[0n,2n],[5n,2n],[10n,2n],[15n,2n],[21n,2n],[26n,2n]]);
  expect(actual.status).toBe(30n);
 });
 it('reads the interlaced and top-field flags where parity=auto or deint=interlaced reads them',()=>{
  // parity=auto: an interlaced frame's AV_FRAME_FLAG_TOP_FIELD_FIRST picks tff (parity 0) or bff (parity 1); deint=interlaced
  // deinterlaces flagged frames as deint=all does. Every output clears AV_FRAME_FLAG_INTERLACED and keeps cur's top-field flag.
  for(const tff of [true,false])for(const mode of [0,1,2,3] as const){
   const frames=[0,1,2,3].map(k=>({id:k,video:gray(7,6,k*5+mode),duration:1n,interlaced:true,tff})),pts=[0n,2n,3n,5n];
   const parity=tff?0:1,naive=naiveYadif({mode,parity,deint:0},frames,pts,6n);
   for(const settings of [{mode,parity:-1,deint:0},{mode,parity:-1,deint:1},{mode,parity,deint:1}] as YadifSettings[]){
    const converter=createYadifConverter<Frame>(settings,input,converterOptions());
    expect(drive(converter,frames,pts,6n),`${tff} ${JSON.stringify(settings)}`).toEqual(naive);
    const flags=createYadifConverter<Frame>(settings,input,converterOptions()),outputs=[...flags.push(frames[0]!,0n),...flags.push(frames[1]!,2n)];
    expect(outputs.map(output=>[output.interlaced,output.topFieldFirst])).toEqual(outputs.map(()=>[false,tff]));flags.dispose();
   }
  }
  // deint=interlaced passes a progressive cur as a clone with its own flags.
  const progressive=[0,1,2].map(k=>({id:k,video:gray(5,5,k),duration:1n,tff:true})),clone=createYadifConverter<Frame>({mode:0,parity:-1,deint:1},input,converterOptions());
  expect([...clone.push(progressive[0]!,0n),...clone.push(progressive[1]!,1n)].map(output=>[output.pts,output.interlaced,output.topFieldFirst])).toEqual([[0n,false,true]]);clone.dispose();
 });
 it('emits the pending second field on an output request and waits while the output wants nothing',()=>{
  const converter=createYadifConverter<Frame>({mode:1,parity:0,deint:0},input,converterOptions());
  const queue:{frame:Frame;pts:bigint}[]=[];let status:{status:number;pts:bigint|null}|null=null;
  const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:status};
  const frames=[0,1].map(k=>({id:k,video:gray(6,4,k),duration:1n}));
  expect(converter.activate(port,true)).toEqual({kind:'request'});
  queue.push({frame:frames[0]!,pts:0n});expect(converter.activate(port,false)).toEqual({kind:'not-ready'});
  queue.push({frame:frames[1]!,pts:1n});
  const first=converter.activate(port,false);expect(first.kind==='frame'&&[first.output.pts,first.output.duration]).toEqual([0n,1n]);
  expect(converter.activate(port,false)).toEqual({kind:'not-ready'});
  const second=converter.activate(port,true);expect(second.kind==='frame'&&second.output.pts).toBe(1n);
  expect(converter.activate(port,true)).toEqual({kind:'request'});
  status={status:EOF,pts:2n};
  const outputs:bigint[]=[];for(;;){const next=converter.activate(port,true);if(next.kind==='frame'){outputs.push(next.output.pts);continue;}expect(next).toEqual({kind:'status',status:EOF,pts:4n});break;}
  expect(outputs).toEqual([2n,3n]);
  converter.dispose();
 });
 it('passes a non-EOF input status through without flushing and accounts held frames against the budget',()=>{
  const converter=createYadifConverter<Frame>({mode:0,parity:-1,deint:0},input,converterOptions());
  const queue:{frame:Frame;pts:bigint}[]=[{frame:{id:0,video:gray(4,4,1),duration:1n},pts:3n}];
  const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:{status:-5,pts:null}};
  expect(converter.activate(port,true)).toEqual({kind:'status',status:-5,pts:6n});
  converter.dispose();
  const tight=createYadifConverter<Frame>({mode:0,parity:-1,deint:0},input,{...converterOptions(),maxStateBytes:100});
  const frames=[0,1,2].map(k=>({id:k,video:gray(5,5,k),duration:1n}));
  expect(failure(()=>drive(tight,frames,[0n,1n,2n],3n)).diagnostic).toBe('resource-budget');
  expect(()=>createYadifConverter<Frame>({mode:0,parity:-1,deint:0},input,{duration:(f:Frame)=>f.duration,maxFrameBytes:1})).toThrow('yadif converter needs the pixel data of pushed frames');
 });
});
