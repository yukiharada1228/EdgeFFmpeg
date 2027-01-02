import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError,createDecimateConverter,createDetelecineConverter,createFieldmatchConverter,createTelecineConverter,decimateClock,decimateDiffs,decimateDrop,decimateMetrics,detelecineClock,
 detelecineSettings,fieldmatchCombedScore,fieldmatchShapeRefusal,fieldmatchWeave,lumaAbsDiff,parseDecimateOptions,parseDetelecineOptions,parseFieldmatchOptions,telecineSettings,videoOperator} from '@edge-ffmpeg/avfilter';
import type {FieldmatchSettings,VideoRateOutput,VideoUpstreamNode} from '@edge-ffmpeg/avfilter';
import {detelecineDownstream} from '../../packages/avfilter/src/video-ops/detelecine.js';
/** A frame with padded strides and a deterministic byte pattern (or a function of plane, x and y). */
const frame=(pixelFormat:string,width:number,height:number,seed:number,value?:(plane:number,x:number,y:number)=>number):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%5),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[y*stride+x]=value?value(index,x,y)&255:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:null,metadata:{tag:seed}};
};
/** Rows of every plane as arrays of bytes (tight). */
const rows=(f:VideoFrameData)=>pixelLayout(f.pixelFormat,f.width,f.height).planes.map((plane,p)=>Array.from({length:plane.height},(_,y)=>[...f.planes[p]!.subarray(y*f.linesizes[p]!,y*f.linesizes[p]!+plane.rowBytes)]));
const fails=(run:()=>unknown,status:number,message:RegExp)=>{try{run();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(status);expect((error as Error).message).toMatch(message);return;}throw new Error('expected a failure');};
const defaults:FieldmatchSettings=parseFieldmatchOptions(null).settings;
it('parses fieldmatch, decimate and detelecine options in shorthand order with unit constants, overrides and native statuses',()=>{
 expect(defaults).toEqual({order:-1,mode:1,field:-1,mchroma:true,y0:0,y1:0,scthresh:12,combmatch:1,cthresh:9,chroma:false,blockx:16,blocky:16,combpel:80});
 expect(parseFieldmatchOptions('tff:pcn_ub:0:bottom:0:4:12:5.5:full:none:-1:1:8:32:100').settings).toEqual({order:1,mode:5,field:0,mchroma:false,y0:4,y1:12,scthresh:5.5,combmatch:2,cthresh:-1,chroma:true,blockx:8,blocky:32,combpel:100});
 expect(parseFieldmatchOptions('order=bff:order=auto:mode=pc_u:combmatch=none:cthresh=max').settings).toMatchObject({order:-1,mode:2,combmatch:0,cthresh:255});
 fails(()=>parseFieldmatchOptions('blockx=6'),234,/^blockx and blocky settings must be power of two$/);fails(()=>parseFieldmatchOptions('combpel=257'),234,/^Combed pixel should not be larger than blockx x blocky$/);
 fails(()=>parseFieldmatchOptions('order=2'),222,/Result too large/);fails(()=>parseFieldmatchOptions('mode=x'),234,/Invalid argument/);fails(()=>parseFieldmatchOptions('field=tff'),234,/Invalid argument/);
 fails(()=>parseFieldmatchOptions('enable=1'),176,/Timeline/);fails(()=>parseFieldmatchOptions('ppsrc=1'),1,/ppsrc=1/);fails(()=>parseFieldmatchOptions('combdbg=pcnub'),1,/combdbg/);
 // Native's init checks come before the refusals.
 fails(()=>parseFieldmatchOptions('ppsrc=1:blocky=12'),234,/power of two/);
 expect(parseDecimateOptions(null).settings).toEqual({cycle:5,dupthresh:1.1,scthresh:15,blockx:32,blocky:32,chroma:true});
 expect(parseDecimateOptions('4:2.5:20:16:8:0:off').settings).toEqual({cycle:4,dupthresh:2.5,scthresh:20,blockx:16,blocky:8,chroma:false});
 fails(()=>parseDecimateOptions('cycle=1'),222,/Result too large/);fails(()=>parseDecimateOptions('blockx=24'),234,/power of two/);fails(()=>parseDecimateOptions('mixed=1'),1,/mixed=1/);fails(()=>parseDecimateOptions('ppsrc=yes'),1,/ppsrc=1/);
 expect(parseDetelecineOptions(null).settings).toEqual({firstField:0,pattern:[2,3],ptsNum:5n,ptsDen:4n,patternPos:0,initLen:0});
 expect(parseDetelecineOptions('b:3322:2').settings).toEqual({firstField:1,pattern:[3,3,2,2],ptsNum:10n,ptsDen:8n,patternPos:2,initLen:2});
 expect(parseDetelecineOptions('pattern=2323:start_frame=3').settings).toMatchObject({patternPos:3,initLen:1});
 fails(()=>parseDetelecineOptions('pattern='),183,/^No pattern provided\.$/);fails(()=>parseDetelecineOptions('pattern=2 3'),183,/non-numeric/);fails(()=>parseDetelecineOptions('start_frame=5'),183,/^Provided start_frame is too big\.$/);
 fails(()=>parseDetelecineOptions('pattern=000'),183,/start_frame is too big/);fails(()=>parseDetelecineOptions('start_frame=14'),222,/Result too large/);
});
it('derives the decimated and detelecined clocks with av_mul_q and refuses unknown rates',()=>{
 const clock=(num:bigint,den:bigint)=>({timeBase:{num:den,den:num},frameRate:{num,den}});
 expect(decimateClock(parseDecimateOptions(null).settings,clock(30000n,1001n))).toEqual({timeBase:{num:1001n,den:24000n},frameRate:{num:24000n,den:1001n}});
 expect(decimateClock(parseDecimateOptions('cycle=2').settings,clock(25n,1n))).toEqual({timeBase:{num:2n,den:25n},frameRate:{num:25n,den:2n}});
 expect(detelecineClock(parseDetelecineOptions(null).settings,clock(30000n,1001n))).toEqual({timeBase:{num:1001n,den:24000n},frameRate:{num:24000n,den:1001n},tsUnit:{num:1n,den:1n}});
 expect(detelecineClock(parseDetelecineOptions('pattern=9').settings,{timeBase:{num:1n,den:90000n},frameRate:{num:25n,den:1n}})).toEqual({timeBase:{num:1n,den:20000n},frameRate:{num:50n,den:9n},tsUnit:{num:3600n,den:1n}});
 fails(()=>decimateClock(parseDecimateOptions(null).settings,{timeBase:{num:1n,den:25n},frameRate:{num:1n,den:0n}}),234,/current rate of 1\/0 is invalid/);
 fails(()=>videoOperator('decimate')!.validate!('yuv410p',parseDecimateOptions('blockx=4') as never),234,/^blockx and blocky must be at least one chroma sample$/);
 expect(()=>videoOperator('decimate')!.validate!('yuv410p',parseDecimateOptions('blockx=4:chroma=0') as never)).not.toThrow();
 fails(()=>detelecineClock(parseDetelecineOptions(null).settings,{timeBase:{num:1n,den:25n},frameRate:{num:0n,den:1n}}),234,/current rate of 0\/1 is invalid/);
});
/** create_weave_frame, restated on row arrays: every other line from src starting at one field, the rest from the neighbour. */
const naiveWeave=(match:number,field:number,prv:VideoFrameData,src:VideoFrameData,nxt:VideoFrameData)=>{
 const s=rows(src),other=rows(match===0||match===3?prv:nxt),srcField=match<3?1-field:field;
 return s.map((plane,p)=>plane.map((row,y)=>(y&1)===srcField?row:other[p]![y]!));
};
it('weaves fields from the neighbouring frames like the independent restatement',()=>{
 for(const format of ['yuv420p','yuv422p','yuv444p'])for(const [w,h]of [[17,10],[8,6],[33,13]] as const){
  const prv=frame(format,w,h,1),src=frame(format,w,h,2),nxt=frame(format,w,h,3);
  for(const match of [0,2,3,4])for(const field of [0,1]){
   const out=fieldmatchWeave(match,field,{prv,src,nxt},1<<20);
   expect(rows(out),`${format} ${w}x${h} ${match} ${field}`).toEqual(naiveWeave(match,field,prv,src,nxt));expect(out.metadata).toEqual(src.metadata);
  }
 }
 expect(()=>fieldmatchWeave(1,0,{prv:frame('yuv420p',8,8,1),src:frame('yuv420p',8,8,1),nxt:frame('yuv420p',8,8,1)},1<<20)).toThrow(/Invalid fieldmatch weave match/);
});
/**
 * calc_combed_score restated on 2-D arrays: the [1 -3 4 -3 1] comb mask with the edge line variants, the chroma mask
 * spread to the luma lines of 4:2:0, and per-pixel attribution of vertically triple-combed pixels to the four overlapping
 * block grids, whose largest count is the score.
 */
function naiveCombed(s:FieldmatchSettings,f:VideoFrameData):number{
 const planes=rows(f),w=f.width,h=f.height,masks:number[][][]=[];
 for(let p=0;p<(s.chroma?3:1);p++){
  const src=planes[p]!,ph=src.length,pw=src[0]!.length,mask=src.map(row=>row.map(()=>s.cthresh<0?1:0));
  if(s.cthresh>=0)for(let y=0;y<ph;y++)for(let x=0;x<pw;x++){
   const at=(dy:number)=>src[y+dy]![x]!;
   // Mirrored neighbours at the two first and two last lines, as the C line variants pick them.
   const m1=y===0?1:-1,p1=y===ph-1?-1:1,m2=y<2?2:-2,p2=y>=ph-2?-2:2;
   const s1=Math.abs(at(0)-at(m1)),s2=Math.abs(at(0)-at(p1)),comb=Math.abs(4*at(0)-3*(at(m1)+at(p1))+(at(m2)+at(p2)))>s.cthresh*6;
   const needs2=y!==0&&y!==ph-1;
   if(s1>s.cthresh&&(!needs2||s2>s.cthresh)&&comb)mask[y]![x]=1;
  }
  masks.push(mask);
 }
 const luma=masks[0]!;
 if(s.chroma){
  const [u,v]=[masks[1]!,masks[2]!],ch=u.length,cw=u[0]!.length;
  const around=(m:number[][],x:number,y:number)=>[[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]].some(([dx,dy])=>m[y+dy!]![x+dx!]===1);
  for(let y=1;y<ch-1;y++)for(let x=1;x<cw-1;x++)if(v[y]![x]===1&&around(v,x,y)||u[y]![x]===1&&around(u,x,y)){
   for(const ly of [2*y,2*y+1,y&1?2*y-1:2*y+2])for(const lx of [2*x,2*x+1])luma[ly]![lx]=1;
  }
 }
 const bins=new Map<string,number>();let max=0;
 const add=(key:string)=>{const n=(bins.get(key)??0)+1;bins.set(key,n);max=Math.max(max,n);};
 for(let y=1;y<h-1;y++)for(let x=0;x<w;x++)if(luma[y-1]![x]&&luma[y]![x]&&luma[y+1]![x]){
  const by=Math.trunc(y/s.blocky),byh=Math.trunc((y+s.blocky/2)/s.blocky),bx=Math.trunc(x/s.blockx),bxh=Math.trunc((x+s.blockx/2)/s.blockx);
  add(`a${by},${bx}`);add(`b${by},${bxh}`);add(`c${byh},${bx}`);add(`d${byh},${bxh}`);
 }
 return max;
}
it('scores combing like the independent restatement',()=>{
 // Alternating field brightness with noise: a combed picture; a smooth ramp: a clean one.
 const combed=(format:string,w:number,h:number,seed:number)=>frame(format,w,h,seed,(p,x,y)=>(y&1?200:40)+((x*7+y*3+seed*11+p*5)%23));
 const smooth=(format:string,w:number,h:number,seed:number)=>frame(format,w,h,seed,(p,x,y)=>x*3+y*2+seed+p);
 let checked=0;
 for(const [w,h]of [[40,20],[33,18],[64,48],[16,12]] as const)for(const format of ['yuv420p','yuv444p','yuv422p'])for(const make of [combed,smooth,(f:string,ww:number,hh:number,seed:number)=>frame(f,ww,hh,seed)])
  for(const options of ['','cthresh=0','cthresh=-1:blockx=8:blocky=8:combpel=10','cthresh=30:blockx=4:blocky=4:combpel=4','chroma=1','chroma=1:blockx=32:blocky=8:combpel=10']){
   const settings=parseFieldmatchOptions(options||null).settings;
   // The chroma spread here is the 4:2:0 one; 4:2:2 and 4:4:4 spill over lines in Native and are compared differentially.
   if(settings.chroma&&format!=='yuv420p')continue;
   if(fieldmatchShapeRefusal(settings,format,w,h))continue;
   const f=make(format,w,h,w+h);
   expect(fieldmatchCombedScore(settings,f),`${format} ${w}x${h} ${options}`).toBe(naiveCombed(settings,f));checked++;
  }
 expect(checked).toBe(150);
 expect(fieldmatchCombedScore(defaults,combed('yuv420p',64,48,1))).toBeGreaterThan(defaults.combpel);expect(fieldmatchCombedScore(defaults,smooth('yuv420p',64,48,1))).toBe(0);
});
it('refuses the fieldmatch shapes whose Native output is undefined',()=>{
 expect(fieldmatchShapeRefusal(defaults,'yuv420p',64,48)).toBeUndefined();
 expect(fieldmatchShapeRefusal(defaults,'yuv420p',64,46)).toMatch(/height 46 .*odd plane heights/);
 expect(fieldmatchShapeRefusal({...defaults,mchroma:false},'yuv420p',64,46)).toBeUndefined();
 expect(fieldmatchShapeRefusal(defaults,'yuv444p',64,47)).toMatch(/odd plane heights/);
 expect(fieldmatchShapeRefusal({...defaults,blocky:32},'yuv444p',64,16)).toMatch(/blocky 32 .*combing mask/);
 expect(fieldmatchShapeRefusal({...defaults,blocky:4},'yuv444p',64,2)).toMatch(/below four lines/);
 expect(fieldmatchShapeRefusal({...defaults,chroma:true,mchroma:false,blocky:4},'yuv420p',64,6)).toMatch(/below four lines/);
 expect(fieldmatchShapeRefusal(defaults,'gray',64,48)).toMatch(/fieldmatch of gray is not implemented/);
});
it('sums luma and block differences and picks the decimated frame like the independent restatement',()=>{
 for(const format of ['yuv420p','yuv422p','yuv444p','gray','yuva420p'])for(const [w,h]of [[40,20],[33,17],[64,48]] as const)for(const options of ['','blockx=4:blocky=4','blockx=16:blocky=64:chroma=0','blockx=512:blocky=512']){
  const a=frame(format,w,h,1),b=frame(format,w,h,2),settings=parseDecimateOptions(options||null).settings,m=decimateMetrics(settings,format,w,h);
  // calc_diffs restated: per-plane cell sums over half blocks (chroma cells shifted by the subsampling), 2x2 maxima, total.
  const pa=rows(a),pb=rows(b),cells=new Map<string,number>();
  for(let p=0;p<(settings.chroma&&pa.length>=3?3:1);p++){
   const sx=p?m.hsub:0,sy=p?m.vsub:0,hx=(settings.blockx/2)>>sx,hy=(settings.blocky/2)>>sy;
   pa[p]!.forEach((row,y)=>row.forEach((value,x)=>{const key=`${Math.trunc(y/hy)},${Math.trunc(x/hx)}`;cells.set(key,(cells.get(key)??0)+Math.abs(value-pb[p]![y]![x]!));}));
  }
  const cell=(i:number,j:number)=>cells.get(`${i},${j}`)??0;let max=-1,total=0;
  for(let i=0;i<m.nyblocks-1;i++)for(let j=0;j<m.nxblocks-1;j++)max=Math.max(max,cell(i,j)+cell(i,j+1)+cell(i+1,j)+cell(i+1,j+1));
  for(const value of cells.values())total+=value;
  expect(decimateDiffs(settings,m,a,b),`${format} ${w}x${h} ${options}`).toEqual({maxbdiff:max,totdiff:total});
  let luma=0;pa[0]!.forEach((row,y)=>row.forEach((value,x)=>{luma+=Math.abs(value-pb[0]![y]![x]!);}));
  if(format!=='gray')expect(lumaAbsDiff(a,b)).toBe(luma);
 }
 const m=decimateMetrics(parseDecimateOptions(null).settings,'yuv420p',64,48);
 expect(m).toMatchObject({scthresh:Math.trunc(255*64*48*15/100),dupthresh:Math.trunc(255*32*32*1.1/100),nxblocks:4,nyblocks:3});
 // The lowest maxbdiff unless a scene change and no duplicate; the first of equal minima; the last scene change.
 const q=(values:readonly (readonly [number,number])[])=>values.map(([maxbdiff,totdiff])=>({maxbdiff,totdiff}));
 expect(decimateDrop(m,q([[Infinity,Infinity],[500,10],[20,10],[20,10],[900,10]]))).toBe(2);
 expect(decimateDrop(m,q([[5000,10],[4000,m.scthresh+1],[3000,10],[3500,m.scthresh+1],[9000,10]]))).toBe(3);
 expect(decimateDrop(m,q([[5000,10],[4000,m.scthresh+1],[30,10],[3500,10],[9000,10]]))).toBe(2);
});
type Held={readonly frame:VideoFrameData;readonly interlaced?:boolean;readonly tff?:boolean;readonly duration?:bigint};
const converterOptions=(format:string,width:number,height:number,released:Held[]=[])=>({video:(h:Held)=>h.frame,duration:(h:Held)=>h.duration??1n,bytes:(h:Held)=>h.frame.planes.reduce((sum,plane)=>sum+plane.byteLength,0),
 release:(h:Held)=>{released.push(h);},interlaced:(h:Held)=>h.interlaced===true,topFieldFirst:(h:Held)=>h.tff===true,maxFrameBytes:1<<22,maxStateBytes:1<<26,geometry:{format,width,height}});
const drive=<F>(converter:{push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>;end(pts:bigint|null):{frames:Iterable<VideoRateOutput<F>>;readonly statusPts:bigint|null};dispose():void},frames:readonly F[],endPts:bigint|null)=>{
 const out:VideoRateOutput<F>[]=[];frames.forEach((f,n)=>out.push(...converter.push(f,BigInt(n))));const end=converter.end(endPts);out.push(...end.frames);const status=end.statusPts;converter.dispose();return {out,status};
};
const pixels=(output:VideoRateOutput<Held>)=>rows(output.generated??output.frame!.frame);
/** Progressive source frames, each with a distinct bright bar that moves: telecined into combed frames by the telecine converter. */
const progressive=(n:number,format='yuv420p',w=64,h=48)=>Array.from({length:n},(_,k)=>frame(format,w,h,k+1,(p,x,y)=>p?128+((x+k)%7):(Math.abs(x-(k*9)%w)<6?230:30)+((y*3+x)%5)));
const telecined=(source:readonly VideoFrameData[],pattern='23',first:0|1=0)=>{
 const converter=createTelecineConverter<Held>(telecineSettings(first,pattern),{timeBase:{num:1001n,den:24000n},frameRate:{num:24000n,den:1001n}},converterOptions('yuv420p',64,48));
 return drive(converter,source.map(f=>({frame:f})),null).out.map(o=>({frame:o.generated!,interlaced:o.interlaced,tff:o.topFieldFirst}) as Held);
};
it('recovers telecined progressive frames with detelecine, restamped at 24000/1001, and refuses consumers of its reused buffers',()=>{
 const source=progressive(12),input=telecined(source);expect(input.length).toBe(15);
 const converter=createDetelecineConverter<Held>(parseDetelecineOptions(null).settings,{timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}},converterOptions('yuv420p',64,48));
 const {out,status}=drive(converter,input,15n);
 expect(out.map(pixels)).toEqual(source.map(rows));expect(out.map(o=>o.pts)).toEqual(source.map((_,n)=>BigInt(n)));
 expect(out.every(o=>o.interlaced===false||o.interlaced===true)).toBe(true);expect(status).toBe(12n);
 // Both field orders and a longer pattern round trip; start_frame enters the pattern mid-way.
 for(const [pattern,first]of [['3322',0],['2332',1],['32',1]] as const){
  const round=drive(createDetelecineConverter<Held>(detelecineSettings(first,pattern,0),{timeBase:{num:1n,den:30n},frameRate:{num:30n,den:1n}},converterOptions('yuv420p',64,48)),telecined(source,pattern,first),null).out;
  expect(round.map(pixels),`${pattern} ${first}`).toEqual(source.map(rows));
 }
 const late=drive(createDetelecineConverter<Held>(detelecineSettings(0,'23',2),{timeBase:{num:1n,den:30n},frameRate:{num:30n,den:1n}},converterOptions('yuv420p',64,48)),input.slice(2),null).out;
 // start_frame=2 enters after four fields with one field of the 3 left (init_len 1): the first frame leaves as is (the
 // combed B/C frame) and is buffered, then the cadence resumes.
 expect(late.length).toBe(11);expect(pixels(late[0]!)).toEqual(rows(input[2]!.frame));expect(late.slice(1).map(pixels)).toEqual(source.slice(2).map(rows));
 const node=(name:string,converts=false):VideoUpstreamNode=>({name,step:{name},automatic:false,converts});
 expect(()=>detelecineDownstream([node('setpts'),node('format'),node('sink')])).not.toThrow();expect(()=>detelecineDownstream([node('scale',true),node('decimate'),node('sink')])).not.toThrow();
 expect(()=>detelecineDownstream([node('trim'),node('decimate'),node('sink')])).toThrow(/decimate after detelecine is not implemented/);expect(()=>detelecineDownstream([node('hflip'),node('sink')])).toThrow(/hflip after detelecine/);
});
it('matches telecined frames back to progressive frames with fieldmatch and drops the duplicates with decimate',()=>{
 const source=progressive(16),input=telecined(source),released:Held[]=[];
 const fm=createFieldmatchConverter<Held>(defaults,converterOptions('yuv420p',64,48,released));
 const matched=drive(fm,input,20n);
 expect(matched.out.length).toBe(input.length);expect(matched.status).toBe(20n);expect(matched.out.map(o=>o.pts)).toEqual(input.map((_,n)=>BigInt(n)));
 const originals=source.map(f=>JSON.stringify(rows(f)));
 expect(matched.out.every(o=>originals.includes(JSON.stringify(pixels(o))))).toBe(true);
 expect(matched.out.every(o=>o.interlaced===false)).toBe(true);
 expect(released.length).toBe(input.length);
 // Progressive frames forwarded as is are the pushed frames themselves (mC); weaves are fresh frames.
 expect(matched.out.some(o=>o.frame!==undefined)).toBe(true);expect(matched.out.some(o=>o.generated!==undefined)).toBe(true);
 const dm=createDecimateConverter<Held>(parseDecimateOptions(null).settings,{timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}},converterOptions('yuv420p',64,48));
 const decimated=drive(dm,matched.out.map(o=>({frame:o.generated??o.frame!.frame})),null);
 expect(decimated.out.map(pixels)).toEqual(source.map(rows));expect(decimated.out.map(o=>[o.pts,o.duration])).toEqual(source.map((_,n)=>[BigInt(n),1n]));expect(decimated.status).toBe(15n);
 // A partial cycle at EOF is forwarded whole; no frame gives the status pts 0.
 const partial=drive(createDecimateConverter<Held>(parseDecimateOptions('cycle=5').settings,{timeBase:{num:1n,den:30n},frameRate:{num:30n,den:1n}},converterOptions('yuv420p',64,48)),progressive(3).map(f=>({frame:f})),9n);
 expect(partial.out.map(o=>o.pts)).toEqual([0n,1n,2n]);expect(partial.status).toBe(2n);
 expect(drive(createDecimateConverter<Held>(parseDecimateOptions(null).settings,{timeBase:{num:1n,den:30n},frameRate:{num:30n,den:1n}},converterOptions('gray',8,8)),[],7n).status).toBe(0n);
 // Zero, one and two frames: the window repeats its only frames; every input status passes with its own pts.
 for(const n of [0,1,2]){const r=drive(createFieldmatchConverter<Held>(defaults,converterOptions('yuv420p',64,48)),input.slice(0,n),33n);expect(r.out.length).toBe(n);expect(r.status).toBe(33n);}
});
it('marks frames it cannot match as interlaced with the matching field as the top-field flag',()=>{
 // Every frame combed with fields from unrelated pictures: no match is clean, combmatch=full keeps mC and flags it.
 const combed=Array.from({length:6},(_,k)=>({frame:frame('yuv420p',64,48,k,(p,x,y)=>p?128:(y&1?(x*13+k*71)%256:(x*29+k*37+128)%256))} as Held));
 for(const [options,tff]of [['combmatch=full',true],['combmatch=full:order=bff',false],['combmatch=full:order=bff:field=top',true]] as const){
  const r=drive(createFieldmatchConverter<Held>(parseFieldmatchOptions(options).settings,converterOptions('yuv420p',64,48)),combed,6n).out;
  expect(r.every(o=>o.interlaced===true&&o.topFieldFirst===tff&&o.frame!==undefined),options).toBe(true);
 }
 // order=auto reads the frame flags: a bottom-field-first interlaced input matches with the bottom field.
 const flagged=combed.map(h=>({...h,interlaced:true,tff:false}));
 const auto=drive(createFieldmatchConverter<Held>(parseFieldmatchOptions('combmatch=full').settings,converterOptions('yuv420p',64,48)),flagged,6n).out;
 expect(auto.every(o=>o.interlaced===true&&o.topFieldFirst===false)).toBe(true);
});
it('registers the inverse telecine operators as chain-only rate operators on the actor and timed paths',()=>{
 for(const name of ['fieldmatch','decimate','detelecine']){const op=videoOperator(name)!;expect(op.role).toBe('rate');expect(op.paths).toEqual(['actor','timed']);expect(op.chainOnly).toBe(true);expect(op.refusesCommands).toBe(true);}
 expect(videoOperator('fieldmatch')!.formats!({name:'fieldmatch'} as never)).toEqual(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p']);
 expect(()=>videoOperator('fieldmatch')!.validate!('yuv420p',parseFieldmatchOptions(null) as never,{numericProfile:'darwin-arm64',input:{format:'yuv420p',width:64,height:46}})).toThrow(/odd plane heights/);
 expect(()=>videoOperator('decimate')!.validate!('yuv420p10le',parseDecimateOptions(null) as never)).toThrow(/more than eight bits/);
});
