import {describe,expect,it} from 'vitest';
import {bwdifFilterEdgeRow,bwdifFilterIntraRow,bwdifFilterLineRow,bwdifFilterPlanes,bwdifGeometry,bwdifPixelFormats,createBwdifConverter,parseBwdifOptions,yadifClock,videoOperator,chainOnlyVideoOperator,supportsVideoPath,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {BwdifSettings,VideoRateOutput,BufferedRateConverter} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
const tb={num:1n,den:10n},fr={num:10n,den:1n},EOF=-541478725;
const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('no failure');};
/** Deterministic pseudo-random samples (LCG) so failures reproduce. */
function samples(count:number,seed:number,max:number):number[]{let state=seed>>>0;return Array.from({length:count},()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%(max+1);});}
/** Smooth ramps with a little noise, so the !diff shortcut, both FILTER_LINE branches and the d +- diff clamps all occur. */
function mixed(count:number,seed:number,max:number):number[]{const noise=samples(count,seed,max);return noise.map((value,k)=>k%5===0?value:Math.min(max,(k*7+seed)%(max+1)));}
type Frame3='prev'|'cur'|'next';
/**
 * Independent restatement of bwdifdsp.c for one row, written from the macros: at(frame, x, rows) reads row y + rows. kind is
 * 'intra' (FILTER_INTRA), 'line' (FILTER1 SPAT_CHECK FILTER_LINE FILTER2) or 'edge' (FILTER1, SPAT_CHECK when spat,
 * FILTER_EDGE, FILTER2). Offsets are in rows.
 */
function naiveRow(at:(frame:Frame3,x:number,rows:number)=>number,w:number,kind:'intra'|'line'|'edge',refs:{p:number;m:number;p2:number;m2:number;p3:number;m3:number;p4:number;m4:number},parity:number,clipMax:number,spat:number):number[]{
 const out:number[]=[],clamp=(v:number)=>Math.min(Math.max(v,0),clipMax),floorDiv=(v:number,d:number)=>Math.floor(v/d);
 for(let x=0;x<w;x++){
  const cur=(r:number)=>at('cur',x,r),prev=(r:number)=>at('prev',x,r),next=(r:number)=>at('next',x,r);
  if(kind==='intra'){out.push(clamp(floorDiv(5077*(cur(refs.m)+cur(refs.p))-981*(cur(refs.m3)+cur(refs.p3)),8192)));continue;}
  const prev2=(r:number)=>parity?prev(r):cur(r),next2=(r:number)=>parity?cur(r):next(r);
  const c=cur(refs.m),e=cur(refs.p),d=floorDiv(prev2(0)+next2(0),2);
  const td0=Math.abs(prev2(0)-next2(0)),td1=floorDiv(Math.abs(prev(refs.m)-c)+Math.abs(prev(refs.p)-e),2),td2=floorDiv(Math.abs(next(refs.m)-c)+Math.abs(next(refs.p)-e),2);
  let diff=Math.max(floorDiv(td0,2),td1,td2);
  if(diff===0){out.push(d);continue;}
  if(kind==='line'||spat){
   const b=floorDiv(prev2(refs.m2)+next2(refs.m2),2)-c,f=floorDiv(prev2(refs.p2)+next2(refs.p2),2)-e;
   diff=Math.max(diff,Math.min(d-e,d-c,Math.max(b,f)),-Math.max(d-e,d-c,Math.min(b,f)));
  }
  let interpol:number;
  if(kind==='edge')interpol=floorDiv(c+e,2);
  else if(Math.abs(c-e)>td0){
   const hf=floorDiv(5570*(prev2(0)+next2(0))-3801*(prev2(refs.m2)+next2(refs.m2)+prev2(refs.p2)+next2(refs.p2))+1016*(prev2(refs.m4)+next2(refs.m4)+prev2(refs.p4)+next2(refs.p4)),4);
   interpol=floorDiv(hf+4309*(c+e)-213*(cur(refs.m3)+cur(refs.p3)),8192);
  }else interpol=floorDiv(5077*(c+e)-981*(cur(refs.m3)+cur(refs.p3)),8192);
  interpol=Math.min(Math.max(interpol,d-diff),d+diff);
  out.push(clamp(interpol));
 }
 return out;
}
type Plane={readonly w:number;readonly h:number;readonly data:number[]};
/** vf_bwdif.c filter_slice restated: per-row choice of intra/edge/line with the mirrored offsets, others copied. Every read
 * is bounds-checked against the plane, proving the offsets stay inside it. */
function naivePlane(prev:Plane,cur:Plane,next:Plane,parity:number,tff:number,intra:boolean,clipMax:number):number[]{
 const {w,h}=cur,out:number[]=[];
 for(let y=0;y<h;y++){
  if(!((y^parity)&1)){out.push(...cur.data.slice(y*w,(y+1)*w));continue;}
  const at=(frame:Frame3,x:number,rows:number)=>{const plane=frame==='prev'?prev:frame==='cur'?cur:next,yy=y+rows;if(yy<0||yy>=h)throw new Error(`read outside the plane at ${x},${yy}`);return plane.data[yy*w+x]!;};
  const p=y+1<h?1:-1,m=y>0?-1:1;
  if(intra)out.push(...naiveRow(at,w,'intra',{p,m,p2:0,m2:0,p3:y+3<h?3:-1,m3:y>2?-3:1,p4:0,m4:0},0,clipMax,0));
  else if(y<4||y+5>h)out.push(...naiveRow(at,w,'edge',{p,m,p2:2,m2:-2,p3:0,m3:0,p4:0,m4:0},parity^tff,clipMax,y<2||y+3>h?0:1));
  else out.push(...naiveRow(at,w,'line',{p:1,m:-1,p2:2,m2:-2,p3:3,m3:-3,p4:4,m4:-4},parity^tff,clipMax,1));
 }
 return out;
}
const gray=(w:number,h:number,seed:number,pts=0n):VideoFrameData=>({width:w,height:h,pixelFormat:'gray',planes:[Uint8Array.from(mixed(w*h,seed,255))],linesizes:[w],pts:{value:pts,timeBase:tb},metadata:{}});
const plane=(frame:VideoFrameData,index=0,w=frame.width,h=frame.height):Plane=>({w,h,data:Array.from({length:w*h},(_,k)=>frame.planes[index]![Math.floor(k/w)*frame.linesizes[index]!+k%w]!)});
describe('bwdif filter kernels',()=>{
 it('match the restated FILTER_INTRA, FILTER_LINE and FILTER_EDGE macros at eight and sixteen bits',()=>{
  let rows=0;
  for(const depth of [8,10,16] as const)for(const w of [1,3,4,7,16,33])for(const seed of [1,2,3,4,5,6])for(const parity of [0,1]){
   const max=(1<<depth)-1,height=9,y=4,Samples=depth===8?Uint8Array:Uint16Array,gen=seed%2?mixed:samples;
   const frames={prev:gen(w*height,seed*7+w,max),cur:gen(w*height,seed*11+w,max),next:gen(w*height,seed*13+w,max)};
   const at=(frame:Frame3,x:number,r:number)=>frames[frame][(y+r)*w+x]!;
   const p=Samples.from(frames.prev),c=Samples.from(frames.cur),n=Samples.from(frames.next),row=y*w;
   const line=new Samples(w),edge0=new Samples(w),edge1=new Samples(w),intra=new Samples(w);
   bwdifFilterLineRow(line,0,p,c,n,row,w,w,-w,2*w,-2*w,3*w,-3*w,4*w,-4*w,parity,max);
   bwdifFilterEdgeRow(edge0,0,p,c,n,row,w,-w,w,2*w,-2*w,parity,max,0);
   bwdifFilterEdgeRow(edge1,0,p,c,n,row,w,w,-w,2*w,-2*w,parity,max,1);
   bwdifFilterIntraRow(intra,0,c,row,w,w,-w,-w,w,max);
   const id=`depth ${depth} w ${w} seed ${seed} parity ${parity}`;
   expect(Array.from(line),id).toEqual(naiveRow(at,w,'line',{p:1,m:-1,p2:2,m2:-2,p3:3,m3:-3,p4:4,m4:-4},parity,max,1));
   expect(Array.from(edge0),id).toEqual(naiveRow(at,w,'edge',{p:-1,m:1,p2:2,m2:-2,p3:0,m3:0,p4:0,m4:0},parity,max,0));
   expect(Array.from(edge1),id).toEqual(naiveRow(at,w,'edge',{p:1,m:-1,p2:2,m2:-2,p3:0,m3:0,p4:0,m4:0},parity,max,1));
   expect(Array.from(intra),id).toEqual(naiveRow(at,w,'intra',{p:1,m:-1,p2:0,m2:0,p3:-1,m3:1,p4:0,m4:0},0,max,0));
   rows++;
  }
  expect(rows).toBe(3*6*6*2);
 });
 it('deinterlaces every plane of the eight-bit storages like the restated filter_slice, with unequal strides',()=>{
  let cases=0;
  for(const [format,w,h] of [['gray',3,4],['gray',16,12],['gray',9,13],['yuv420p',5,8],['yuv420p',7,7],['yuv422p',13,9],['yuv444p',10,4],['yuva420p',9,11],['gbrp',12,6],['yuvj420p',11,10],['yuv420p',32,24]] as const){
   const chroma=(index:number)=>index===1||index===2?{w:format==='yuv444p'||format==='gbrp'?w:Math.ceil(w/2),h:format==='yuv422p'||format==='yuv444p'||format==='gbrp'?h:Math.ceil(h/2)}:{w,h};
   const count=format==='gray'?1:format==='yuva420p'?4:3;
   const make=(seed:number,pad:number):VideoFrameData=>{const planes:Uint8Array[]=[],linesizes:number[]=[];for(let i=0;i<count;i++){const size=chroma(i),stride=size.w+pad,data=new Uint8Array(stride*size.h);const values=mixed(size.w*size.h,seed+i,255);for(let y=0;y<size.h;y++)for(let x=0;x<size.w;x++)data[y*stride+x]=values[y*size.w+x]!;planes.push(data);linesizes.push(stride);}return {width:w,height:h,pixelFormat:format,planes,linesizes,pts:null,metadata:{}};};
   const prev=make(100,0),cur=make(200,3),next=make(300,1);
   for(const [parity,tff,field] of [[0,1,'normal'],[1,1,'normal'],[1,0,'back-end'],[0,0,'end'],[1,1,'end']] as const){
    const out=bwdifFilterPlanes(prev,cur,next,parity,tff,field,1<<20);
    expect(out.pixelFormat).toBe(format);
    for(let i=0;i<count;i++){
     const size=chroma(i),expected=naivePlane(plane(prev,i,size.w,size.h),plane(cur,i,size.w,size.h),plane(next,i,size.w,size.h),parity,tff,field==='end',255);
     expect(Array.from(plane(out,i,size.w,size.h).data),`${format} ${w}x${h} plane ${i} parity ${parity} tff ${tff} ${field}`).toEqual(expected);
    }
    cases++;
   }
  }
  expect(cases).toBe(55);
 });
 it('refuses layouts without storage, size changes, tiny planes and the allocation bound',()=>{
  const frame=gray(8,6,1);
  expect(failure(()=>bwdifFilterPlanes(frame,frame,frame,0,1,'normal',10)).diagnostic).toBe('resource-budget');
  expect(failure(()=>bwdifFilterPlanes(frame,frame,gray(8,7,2),0,1,'normal',1<<20))).toEqual({message:'bwdif of frames whose size or format changes is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
  const rgb:VideoFrameData={width:4,height:4,pixelFormat:'rgb24',planes:[new Uint8Array(48)],linesizes:[12],pts:null,metadata:{}};
  expect(failure(()=>bwdifFilterPlanes(rgb,rgb,rgb,0,1,'normal',1<<20))).toEqual({message:'bwdif in pixel format rgb24 is not implemented',exitCode:1,diagnostic:'unsupported-filter'});
  expect(()=>bwdifFilterPlanes(gray(4,3,1),gray(4,3,1),gray(4,3,1),0,1,'normal',1<<20)).toThrow('bwdif plane of less than 3 columns or 4 lines');
  expect(()=>bwdifFilterPlanes({...frame,planes:[new Uint8Array(3)]},frame,frame,0,1,'normal',1<<20)).toThrow('Invalid bwdif plane stride or storage');
 });
});
describe('bwdif options and configuration',()=>{
 const defaults:BwdifSettings={mode:1,parity:-1,deint:0};
 const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'bwdif': ${reason}`;
 it('parses bwdif_options positionally and by name with unit constants, rounding and overrides (mode defaults to send_field)',()=>{
  expect(parseBwdifOptions(null)).toEqual(defaults);expect(parseBwdifOptions('')).toEqual(defaults);
  expect(parseBwdifOptions('0')).toEqual({...defaults,mode:0});
  expect(parseBwdifOptions('send_frame:bff:interlaced')).toEqual({mode:0,parity:1,deint:1});
  expect(parseBwdifOptions('mode=send_field:parity=tff')).toEqual({mode:1,parity:0,deint:0});
  expect(parseBwdifOptions(' mode = 0.5 : parity = bff : mode = 0.6 ')).toEqual({mode:1,parity:1,deint:0});
  expect(parseBwdifOptions('mode=0.5')).toEqual({...defaults,mode:0});
  expect(parseBwdifOptions('mode=default:parity=max:deint=min')).toEqual({mode:1,parity:1,deint:0});
  expect(parseBwdifOptions('mode=none:parity=min:deint=max')).toEqual({mode:0,parity:-1,deint:1});
 });
 it('keeps the Native statuses and refuses what is not implemented',()=>{
  for(const [args,name] of [['mode=2','mode'],['2','mode'],['mode=1.6','mode'],['mode=-0.5','mode'],['all','mode'],['parity=inf','parity'],['deint=1.5','deint']] as const)expect(failure(()=>parseBwdifOptions(args)),args).toEqual({message:applying(name,'Result too large'),exitCode:222,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['mode=send_frame_nospatial','mode'],['mode=bad','mode'],['mode=','mode'],['parity=nan','parity'],['tff','mode'],['deint=send_field','deint']] as const)expect(failure(()=>parseBwdifOptions(args)),args).toEqual({message:applying(name,'Invalid argument'),exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseBwdifOptions('foo=1'))).toEqual({message:applying('foo','Option not found'),exitCode:8,diagnostic:'invalid-arguments'});
  expect(failure(()=>parseBwdifOptions('1:0:1:4'))).toEqual({message:"No option name near '4'",exitCode:234,diagnostic:'invalid-arguments'});
  for(const [args,message] of [['enable=1','bwdif timeline (enable) is not implemented'],['threads=2','bwdif generic option threads is not implemented'],["mode=\\'1\\'",'Quoted or escaped bwdif options are not implemented'],['/mode=file','bwdif option /mode (loading the value from a file) is not implemented'],['mode=send_frame+1','Only numeric or named bwdif mode values are implemented']] as const)expect(failure(()=>parseBwdifOptions(args)),args).toEqual({message,exitCode:1,diagnostic:'unsupported-filter'});
 });
 it('uses the yadif clock and fails small frames and small planes like config_props',()=>{
  expect(yadifClock(defaults,{timeBase:tb,frameRate:fr},'bwdif')).toEqual({timeBase:{num:1n,den:20n},frameRate:{num:20n,den:1n},ptsMultiplier:2});
  expect(failure(()=>yadifClock(defaults,{timeBase:tb,frameRate:{num:0n,den:1n}},'bwdif')).message).toBe('bwdif send_field modes on a link with an unknown frame rate are not implemented');
  const common='Video of less than 3 columns or lines is not supported',planes='Video with planes less than 3 columns or 4 lines is not supported';
  for(const [w,h,format,message] of [[2,12,'yuv420p',common],[16,2,'gray',common],[4,3,'gray',planes],[5,6,'yuv420p',planes],[4,8,'yuv420p',planes],[6,3,'yuv422p',planes],[8,7,'yuv410p',planes],[8,16,'yuv411p',planes],[8,6,'yuv440p',planes],[9,6,'yuvj420p',planes]] as const)expect(failure(()=>bwdifGeometry(w,h,format)),`${w}x${h} ${format}`).toEqual({message,exitCode:234,diagnostic:'invalid-arguments'});
  for(const [w,h,format] of [[3,4,'gray'],[3,4,'gbrp'],[5,7,'yuv420p'],[5,4,'yuv422p'],[9,13,'yuv410p'],[9,4,'yuv411p'],[11,16,'yuv411p'],[3,7,'yuv440p'],[5,7,'yuva420p'],[5,7,'yuv420p10le']] as const)expect(bwdifGeometry(w,h,format),`${w}x${h} ${format}`).toEqual({width:w,height:h});
 });
 it('registers bwdif as a chain-only rate operator on the actor and timed paths with the vf_bwdif.c format list',()=>{
  const op=videoOperator('bwdif')!;
  expect([op.role,op.chainOnly,op.refusesCommands,[...op.paths]]).toEqual(['rate',true,true,['actor','timed']]);
  expect(chainOnlyVideoOperator('bwdif')).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('bwdif',path)).toBe(false);
  expect(bwdifPixelFormats.length).toBe(48);expect(bwdifPixelFormats.slice(0,6)).toEqual(['yuv410p','yuv411p','yuv420p','yuv422p','yuv440p','yuv444p']);expect(bwdifPixelFormats.slice(-4)).toEqual(['gbrap','gbrap16le','gray','gray16le']);
  for(const format of ['gray','yuv420p','yuv422p','yuv444p','yuva420p','gbrp','yuvj420p','yuvj422p','yuvj444p'])expect(()=>op.validate!(format,{name:'bwdif',settings:defaults} as never),format).not.toThrow();
  for(const format of ['yuv410p','gbrap','yuv420p10le','gray16le','yuva444p'])expect(failure(()=>op.validate!(format,{name:'bwdif',settings:defaults} as never))).toEqual({message:`bwdif in pixel format ${format} is not implemented`,exitCode:1,diagnostic:'unsupported-filter'});
  for(const name of ['bwdif_cuda','bwdif_vulkan'])expect(videoOperator(name)).toBeUndefined();
 });
});
type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint;readonly interlaced?:boolean;readonly tff?:boolean};
const converterOptions=(released:number[]=[])=>({video:(f:Frame)=>f.video,duration:(f:Frame)=>f.duration,bytes:(f:Frame)=>f.video.planes[0]!.length,release:(f:Frame)=>{released.push(f.id);},interlaced:(f:Frame)=>f.interlaced===true,topFieldFirst:(f:Frame)=>f.tff===true,maxFrameBytes:1<<20});
/**
 * Independent restatement of bwdif over yadif_common.c for a finite progressive input: frame i is deinterlaced with prev =
 * frame i-1 (frame 0 for the first) and next = frame i+1 (the last frame again at EOF, stamped 2*p[n-1] - p[n-2], or p[0]
 * alone). current_field: the first frame's first field is filter_intra (YADIF_FIELD_END since the context is zeroed and
 * the first frame is cloned), except with a single frame, where request_frame's YADIF_FIELD_BACK_END overwrites it before
 * that frame is filtered; the last frame's second field (send_field) is filter_intra (BACK_END becomes END).
 */
function naiveBwdif(settings:BwdifSettings,frames:readonly Frame[],pts:readonly bigint[],statusPts:bigint){
 const out:{pixels:number[];pts:bigint;duration:bigint}[]=[],n=frames.length,tff=settings.parity===-1?1:settings.parity^1;
 for(let i=0;i<n;i++){
  const cur=frames[i]!,prev=frames[Math.max(i-1,0)]!,next=frames[Math.min(i+1,n-1)]!,nextPts=i+1<n?pts[i+1]!:n>1?2n*pts[n-1]!-pts[n-2]!:pts[0]!;
  if(settings.deint){out.push({pixels:plane(cur.video).data,pts:2n*pts[i]!,duration:2n*cur.duration});continue;}
  const field=(parity:number,intra:boolean)=>naivePlane(plane(prev.video),plane(cur.video),plane(next.video),parity,tff,intra,255);
  out.push({pixels:field(tff^1,i===0&&n>1),pts:2n*pts[i]!,duration:settings.mode?cur.duration:2n*cur.duration});
  if(settings.mode)out.push({pixels:field(tff,i===n-1),pts:pts[i]!+nextPts,duration:cur.duration});
 }
 return {out,status:2n*statusPts};
}
const listed=(output:VideoRateOutput<Frame>)=>({pixels:Array.from(output.generated!.planes[0]!),pts:output.pts,duration:output.duration as bigint});
function drive(converter:BufferedRateConverter<Frame>,frames:readonly Frame[],pts:readonly bigint[],statusPts:bigint|null){
 const out:ReturnType<typeof listed>[]=[];for(const [index,frame]of frames.entries())for(const output of converter.push(frame,pts[index]!))out.push(listed(output));
 const end=converter.end(statusPts);for(const output of end.frames)out.push(listed(output));
 return {out,status:end.statusPts};
}
describe('bwdif converter',()=>{
 const input={timeBase:tb,frameRate:fr};
 it('buffers prev/cur/next, tracks current_field and stamps fields like the restated yadif_common.c',()=>{
  let runs=0;
  for(const settings of [{mode:1,parity:-1,deint:0},{mode:0,parity:-1,deint:0},{mode:1,parity:1,deint:0},{mode:0,parity:0,deint:0},{mode:1,parity:0,deint:1},{mode:0,parity:-1,deint:1}] as BwdifSettings[])for(const count of [1,2,3,6]){
   const pts=Array.from({length:count},(_,k)=>BigInt(3*k+(k%2))),frames=pts.map((value,k)=>({id:k,video:gray(9,10,k*31+count,value),duration:BigInt(1+k%3)}));
   const released:number[]=[],converter=createBwdifConverter<Frame>(settings,input,converterOptions(released));
   const statusPts=pts.at(-1)!+1n,actual=drive(converter,frames,pts,statusPts),expected=naiveBwdif(settings,frames,pts,statusPts);
   expect(actual,`${JSON.stringify(settings)} ${count}`).toEqual(expected);
   converter.dispose();expect(converter.retainedFrames).toBe(0);expect(released.sort((a,b)=>a-b)).toEqual(pts.map((_,k)=>k));runs++;
  }
  expect(runs).toBe(24);
 });
 it('uses filter_intra exactly on the first frame first field and the last frame second field',()=>{
  // Intra output depends on cur alone: with prev and next replaced by noise, those fields are unchanged.
  const frames=[0,1,2].map(k=>({id:k,video:gray(8,12,k+40,BigInt(k)),duration:1n}));
  const run=(list:readonly Frame[])=>drive(createBwdifConverter<Frame>({mode:1,parity:0,deint:0},input,converterOptions()),list,[0n,1n,2n],3n).out.map(({pixels})=>pixels);
  const base=run(frames),noisy=run([frames[0]!,{...frames[1]!,video:gray(8,12,999,1n)},frames[2]!]);
  expect(base.length).toBe(6);
  expect(noisy[0]).toEqual(base[0]);expect(noisy[5]).toEqual(base[5]);expect(noisy[1]).not.toEqual(base[1]);expect(noisy[4]).not.toEqual(base[4]);
  const intra=naivePlane(plane(frames[0]!.video),plane(frames[0]!.video),plane(frames[0]!.video),0,1,true,255);
  expect(base[0]).toEqual(intra);
  const last=naivePlane(plane(frames[2]!.video),plane(frames[2]!.video),plane(frames[2]!.video),1,1,true,255);
  expect(base[5]).toEqual(last);
 });
 it('emits the pending second field on an output request, ends at guess_status_pts and refuses interlaced frames where read',()=>{
  const converter=createBwdifConverter<Frame>({mode:1,parity:0,deint:0},input,converterOptions());
  const queue:{frame:Frame;pts:bigint}[]=[];let status:{status:number;pts:bigint|null}|null=null;
  const port={consume:()=>queue.shift()??null,acknowledge:()=>queue.length?null:status};
  const frames=[0,1].map(k=>({id:k,video:gray(6,8,k),duration:1n}));
  expect(converter.activate(port,true)).toEqual({kind:'request'});
  queue.push({frame:frames[0]!,pts:0n});expect(converter.activate(port,false)).toEqual({kind:'not-ready'});
  queue.push({frame:frames[1]!,pts:1n});
  const first=converter.activate(port,false);expect(first.kind==='frame'&&[first.output.pts,first.output.duration]).toEqual([0n,1n]);
  const second=converter.activate(port,true);expect(second.kind==='frame'&&second.output.pts).toBe(1n);
  status={status:EOF,pts:2n};
  const outputs:bigint[]=[];for(;;){const next=converter.activate(port,true);if(next.kind==='frame'){outputs.push(next.output.pts);continue;}expect(next).toEqual({kind:'status',status:EOF,pts:4n});break;}
  expect(outputs).toEqual([2n,3n]);converter.dispose();
  // parity=auto reads an interlaced frame's top-field flag; deint=interlaced deinterlaces flagged frames as deint=all does.
  for(const tff of [true,false]){
   const flagged=[0,1,2].map(k=>({id:k,video:gray(5,6,k),duration:1n,interlaced:true,tff})),naive=naiveBwdif({mode:1,parity:tff?0:1,deint:0},flagged,[0n,1n,2n],3n);
   for(const settings of [{mode:1,parity:-1,deint:0},{mode:1,parity:-1,deint:1},{mode:1,parity:tff?0:1,deint:1}] as BwdifSettings[])expect(drive(createBwdifConverter<Frame>(settings,input,converterOptions()),flagged,[0n,1n,2n],3n),`${tff} ${JSON.stringify(settings)}`).toEqual(naive);
  }
  expect(()=>createBwdifConverter<Frame>({mode:0,parity:-1,deint:0},input,{duration:(f:Frame)=>f.duration,maxFrameBytes:1})).toThrow('bwdif converter needs the pixel data of pushed frames');
  const tight=createBwdifConverter<Frame>({mode:0,parity:-1,deint:0},input,{...converterOptions(),maxStateBytes:100});
  expect(failure(()=>drive(tight,[0,1,2].map(k=>({id:k,video:gray(5,5,k),duration:1n})),[0n,1n,2n],3n)).diagnostic).toBe('resource-budget');
 });
});
