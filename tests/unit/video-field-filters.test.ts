import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError,copyFrame,createFieldorderConverter,createSeparatefieldsConverter,createSetparamsConverter,createTelecineConverter,createWeaveConverter,fieldorderWritable,parseFieldorderOptions,parseSeparatefieldsOptions,parseSetparamsOptions,parseTelecineOptions,parseWeaveOptions,rateOutputEvent,requireFieldFlags,separateField,separateFieldsFit,separatefieldsClock,separatefieldsGeometry,shiftFieldOrder,telecineClock,telecineMerge,telecineSettings,videoOperator,weaveClock,weaveFrames} from '@edge-ffmpeg/avfilter';
import type {VideoRateOutput,VideoUpstreamNode,TimedVideoFrameEvent} from '@edge-ffmpeg/avfilter';
/** A frame with padded strides and a deterministic byte pattern. */
const frame=(pixelFormat:string,width:number,height:number,seed:number):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:null,metadata:{tag:seed}};
};
/** Rows of every plane as arrays of bytes (tight). */
const rows=(f:VideoFrameData)=>pixelLayout(f.pixelFormat,f.width,f.height).planes.map((plane,p)=>Array.from({length:plane.height},(_,y)=>[...f.planes[p]!.subarray(y*f.linesizes[p]!,y*f.linesizes[p]!+plane.rowBytes)]));
/** Independent restatements of the C loops, working on row arrays. */
const naiveSeparate=(f:VideoFrameData,type:number)=>{const half=pixelLayout(f.pixelFormat,f.width,f.height/2);return rows(f).map((plane,p)=>Array.from({length:half.planes[p]!.height},(_,y)=>plane[type+2*y]!));};
const naiveWeave=(prev:VideoFrameData,cur:VideoFrameData,field1:number)=>{
 const out=pixelLayout(cur.pixelFormat,cur.width,cur.height*2),a=rows(cur),b=rows(prev);
 return out.planes.map((plane,p)=>{const result:number[][]=Array.from({length:plane.height},()=>[]);const h=a[p]!.length,comp=2*h>plane.height?1:0;
  for(let y=0;y<h-comp*field1;y++)result[field1+2*y]=a[p]![y]!;for(let y=0;y<h-comp*(1-field1);y++)result[1-field1+2*y]=b[p]![y]!;return result;});
};
const naiveMerge=(earlier:VideoFrameData,later:VideoFrameData,first:number)=>{const a=rows(earlier),b=rows(later);return a.map((plane,p)=>plane.map((row,y)=>(y&1)===first?row:b[p]![y]!));};
/** vf_fieldorder.c on one plane: pointer walk, with dst aliasing src in place. */
const naiveShift=(plane:number[][],tff:boolean,inPlace:boolean)=>{
 const h=plane.length,step=h>2?1:0,src=plane.map(row=>[...row]),dst=inPlace?src:plane.map(row=>row.map(()=>-1));
 if(tff){let d=0,s=0;for(let line=0;line<h;line++){dst[d]=[...src[1+line<h?s+step:s-2*step]!];d+=step;s+=step;}}
 else{let d=(h-1)*step,s=(h-1)*step;for(let line=h-1;line>=0;line--){dst[d]=[...src[line>0?s-step:s+2*step]!];d-=step;s-=step;}}
 return dst;
};
const fails=(run:()=>unknown,status:number,message:RegExp)=>{try{run();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(status);expect((error as Error).message).toMatch(message);return;}throw new Error('expected a failure');};
it('parses the field filter options in shorthand order with unit constants, overrides and native statuses',()=>{
 expect(parseSeparatefieldsOptions(null)).toEqual({name:'separatefields'});
 fails(()=>parseSeparatefieldsOptions('1'),234,/No option name near '1'/);fails(()=>parseSeparatefieldsOptions('foo=1'),8,/'foo' to filter 'separatefields': Option not found/);
 fails(()=>parseSeparatefieldsOptions('enable=1'),176,/Timeline \('enable' option\) not supported with filter 'separatefields'/);
 expect(parseWeaveOptions('weave','b')).toEqual({name:'weave',firstField:1});expect(parseWeaveOptions('doubleweave','first_field=bottom:first_field=t')).toEqual({name:'doubleweave',firstField:0});
 expect(parseWeaveOptions('weave','first_field=max').firstField).toBe(1);fails(()=>parseWeaveOptions('weave','2'),222,/Result too large/);fails(()=>parseWeaveOptions('weave','x'),234,/Invalid argument/);
 expect(parseTelecineOptions(null).settings).toEqual({firstField:0,pattern:[2,3],ptsNum:4n,ptsDen:5n,outCount:2});
 expect(parseTelecineOptions('bottom:0923').settings).toEqual({firstField:1,pattern:[0,9,2,3],ptsNum:8n,ptsDen:14n,outCount:5});
 fails(()=>parseTelecineOptions('pattern='),183,/^No pattern provided\.$/);fails(()=>parseTelecineOptions('pattern=2 3'),183,/non-numeric/);fails(()=>parseTelecineOptions('pattern=000'),1,/zeros only/);
 expect(parseFieldorderOptions(null)).toEqual({name:'fieldorder',tff:true,writable:true});expect(parseFieldorderOptions('bff').tff).toBe(false);expect(parseFieldorderOptions('order=1').tff).toBe(true);
 fails(()=>parseFieldorderOptions('enable=1'),1,/fieldorder timeline \(enable\) is not implemented/);fails(()=>parseFieldorderOptions('order=2'),222,/Result too large/);
 expect(parseSetparamsOptions('setparams','tff:pc:bt709:vlog:ipt-c2:bottom:straight')).toEqual({name:'setparams',mode:1,range:2,colorPrimaries:1,colorTrc:256,colorspace:15,chromaLocation:6,alphaMode:2});
 expect(parseSetparamsOptions('setparams','colorspace=ycgco-re:color_primaries=jedec-p22:range=auto')).toMatchObject({colorspace:16,colorPrimaries:22,range:-1});
 expect(parseSetparamsOptions('setfield','prog')).toMatchObject({name:'setfield',mode:2,range:-1});fails(()=>parseSetparamsOptions('setfield','range=pc'),8,/Option not found/);
 fails(()=>parseSetparamsOptions('setparams','colorspace=18'),222,/Result too large/);fails(()=>parseSetparamsOptions('setfield','enable=1'),176,/Timeline/);
});
it('copies fields, weaves, merges and shifts lines like the independent restatements',()=>{
 for(const format of ['yuv420p','gray','nv12','rgb24','yuva420p','gbrp','monow','yuv422p'])for(const [w,h]of [[7,8],[5,12],[9,4],[16,2]] as const){
  const f=frame(format,w,h,w*h);
  if(separateFieldsFit(format,w,h))for(const type of [0,1] as const)expect(rows(separateField(f,type,1<<20)),`${format} ${w}x${h} ${type}`).toEqual(naiveSeparate(f,type));
  for(const hh of [h,h+1,3])for(const field of [0,1] as const){const a=frame(format,w,hh,1),b=frame(format,w,hh,2);expect(rows(weaveFrames(a,b,field,1<<20)),`${format} weave ${w}x${hh}`).toEqual(naiveWeave(a,b,field));}
  for(const field of [0,1] as const){const a=frame(format,w,h,3);expect(rows(telecineMerge(a,f,field,1<<20))).toEqual(naiveMerge(a,f,field));}
  expect(rows(copyFrame(f,1<<20,'telecine'))).toEqual(rows(f));
  if(!['yuv420p','nv12','yuva420p','monow'].includes(format))for(const tff of [false,true])for(const inPlace of [false,true])for(const hh of [h,1,2,3]){
   const g=frame(format,w,hh,hh+5);if(!inPlace&&hh<=2)continue;expect(rows(shiftFieldOrder(g,tff,inPlace,1<<20)),`${format} ${hh} ${tff} ${inPlace}`).toEqual(rows(g).map(plane=>naiveShift(plane,tff,inPlace)));
  }
 }
 expect(separateFieldsFit('yuv420p',8,6)).toBe(false);expect(separateFieldsFit('yuv420p',8,8)).toBe(true);expect(separateFieldsFit('gray',8,6)).toBe(true);expect(separateFieldsFit('gray',8,5)).toBe(false);
 fails(()=>separatefieldsGeometry('gray',8,5),183,/^height must be even$/);fails(()=>separatefieldsGeometry('yuv420p',8,10),1,/reads past the chroma plane/);
 expect(weaveFrames(frame('gray',4,2,1),frame('gray',4,2,2),0,1<<20).metadata).toEqual({tag:2});
 expect(()=>weaveFrames(frame('gray',4,2,1),frame('gray',4,2,2),0,10)).toThrow(/allocation limit/);
});
it('derives the clocks of config_props_output and config_output without reducing where Native does not',()=>{
 const clock={timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}};
 expect(separatefieldsClock(clock)).toEqual({timeBase:{num:1001n,den:60000n},frameRate:{num:60000n,den:1001n}});
 expect(weaveClock(clock,false)).toEqual({timeBase:{num:2002n,den:30000n},frameRate:{num:30000n,den:2002n}});expect(weaveClock(clock,true)).toEqual(clock);
 expect(telecineClock(telecineSettings(0,'23'),{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}})).toEqual({timeBase:{num:4n,den:125n},frameRate:{num:125n,den:4n},tsUnit:{num:1n,den:1n}});
 expect(telecineClock(telecineSettings(0,'3'),{timeBase:{num:3n,den:7n},frameRate:{num:7n,den:3n}})).toEqual({timeBase:{num:2n,den:7n},frameRate:{num:7n,den:2n},tsUnit:{num:1n,den:1n}});
 fails(()=>telecineClock(telecineSettings(0,'23'),{timeBase:{num:1n,den:25n},frameRate:{num:1n,den:0n}}),234,/^The input needs a constant frame rate; current rate of 1\/0 is invalid$/);
});
type Held={readonly frame:VideoFrameData;readonly interlaced?:boolean;readonly tff?:boolean};
const options=(geometry:{format:string;width:number;height:number})=>({video:(h:Held)=>h.frame,duration:()=>1n,interlaced:(h:Held)=>h.interlaced===true,topFieldFirst:(h:Held)=>h.tff===true,maxFrameBytes:1<<20,geometry});
const drain=(converter:{push(frame:Held,pts:bigint|null):Iterable<VideoRateOutput<Held>>;end(pts:bigint|null):{frames:Iterable<VideoRateOutput<Held>>;readonly statusPts:bigint|null}},input:readonly Held[],eof:bigint)=>{
 const out:VideoRateOutput<Held>[]=[];input.forEach((held,n)=>out.push(...converter.push(held,BigInt(n*3))));const end=converter.end(eof);out.push(...end.frames);return {out,status:end.statusPts};
};
it('runs the converters with Native timestamps, durations, field flags and EOF timestamps',()=>{
 const frames=Array.from({length:4},(_,n)=>({frame:frame('gray',4,4,n)}));
 // separatefields: first field (bottom unless tff) at pts * 2, the previous second field at prev + cur, the last at prev + EOF pts.
 const sep=drain(createSeparatefieldsConverter<Held>(options({format:'gray',width:4,height:2})),frames,12n);
 expect(sep.out.map(o=>[o.pts,o.duration,o.interlaced,o.topFieldFirst])).toEqual([[0n,1n,false,false],[3n,1n,false,false],[6n,1n,false,false],[9n,1n,false,false],[12n,1n,false,false],[15n,1n,false,false],[18n,1n,false,false],[21n,1n,false,false]]);
 expect(sep.status).toBe(21n);expect(rows(sep.out[0]!.generated!)).toEqual(naiveSeparate(frames[0]!.frame,1));expect(rows(sep.out[1]!.generated!)).toEqual(naiveSeparate(frames[0]!.frame,0));
 // weave: pairs with pts cur / 2 (truncated) in the doubled time base, interlaced and tff from first_field; EOF pts rescaled.
 const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
 const weave=drain(createWeaveConverter<Held>(1,false,clock,options({format:'gray',width:4,height:8})),frames,13n);
 expect(weave.out.map(o=>[o.pts,o.interlaced,o.topFieldFirst])).toEqual([[1n,true,false],[4n,true,false]]);expect(weave.status).toBe(7n);
 expect(rows(weave.out[0]!.generated!)).toEqual(naiveWeave(frames[0]!.frame,frames[1]!.frame,0));
 // doubleweave: prev's pts, the field order swapping on every other input frame.
 const dw=drain(createWeaveConverter<Held>(0,true,clock,options({format:'gray',width:4,height:8})),frames,12n);
 expect(dw.out.map(o=>o.pts)).toEqual([0n,3n,6n]);expect(rows(dw.out[0]!.generated!)).toEqual(naiveWeave(frames[0]!.frame,frames[1]!.frame,1));expect(rows(dw.out[1]!.generated!)).toEqual(naiveWeave(frames[1]!.frame,frames[2]!.frame,0));
 // telecine 23: 2 fields (copy), 3 fields (copy + buffer), then a merged frame; pts start + frames sent so far. Slot 0
 // keeps the interlaced and top-field flags of its merge: the progressive copy at pts 5 leaves flagged.
 const tc=drain(createTelecineConverter<Held>(telecineSettings(0,'23'),clock,options({format:'gray',width:4,height:4})),[...frames,{frame:frame('gray',4,4,9)}],15n);
 expect(tc.out.map(o=>[o.pts,o.interlaced,o.topFieldFirst])).toEqual([[0n,false,false],[1n,false,false],[2n,true,true],[3n,true,true],[4n,false,false],[5n,true,true]]);expect(tc.status).toBe(19n);
 expect(rows(tc.out[2]!.generated!)).toEqual(naiveMerge(frames[1]!.frame,frames[2]!.frame,0));
 // setfield/setparams: flags only, the same frame; fieldorder: progressive and same-order frames pass.
 const sf=drain(createSetparamsConverter<Held>('setfield',0,options({format:'gray',width:4,height:4})),frames.slice(0,1),3n);
 expect(sf.out.map(o=>[o.frame===frames[0],o.interlaced,o.topFieldFirst,o.duration])).toEqual([[true,true,false,null]]);expect(sf.status).toBe(3n);
 const fo=drain(createFieldorderConverter<Held>(true,false,options({format:'gray',width:4,height:4})),[{frame:frames[0]!.frame},{frame:frames[1]!.frame,interlaced:true,tff:true},{frame:frames[2]!.frame,interlaced:true}],9n);
 expect(fo.out.map(o=>[o.generated===undefined,o.topFieldFirst])).toEqual([[true,undefined],[true,undefined],[false,true]]);
 expect(rows(fo.out[2]!.generated!)).toEqual(rows(frames[2]!.frame).map(plane=>naiveShift(plane,true,false)));
});
it('applies rate output field flags to events and checks frame flag provenance upstream',()=>{
 const event:TimedVideoFrameEvent={kind:'frame',frame:frame('gray',2,2,1),duration:2n,topFieldFirst:true};
 expect(rateOutputEvent({frame:event,pts:5n,duration:null,interlaced:true},{num:1n,den:25n},e=>e)).toMatchObject({interlaced:true,topFieldFirst:true,duration:2n});
 expect(rateOutputEvent({frame:event,pts:5n,duration:null,interlaced:false,topFieldFirst:false},{num:1n,den:25n},e=>e)).not.toHaveProperty('topFieldFirst');
 expect(rateOutputEvent<TimedVideoFrameEvent>({generated:frame('gray',2,2,2),pts:1n,duration:1n},{num:1n,den:25n},e=>e)).not.toHaveProperty('interlaced');
 const node=(name:string,step:object={name},converts=false):VideoUpstreamNode=>({name,step:step as VideoUpstreamNode['step'],automatic:false,converts});
 expect(fieldorderWritable([node('source')])).toBe(true);expect(fieldorderWritable([node('weave'),node('source')])).toBe(true);expect(fieldorderWritable([node('setpts'),node('telecine'),node('source')])).toBe(false);
 expect(fieldorderWritable([node('setfield',{name:'setfield',mode:1}),node('scale',{name:'scale'},true),node('source')])).toBe(true);
 expect(fieldorderWritable([node('setfield',{name:'setfield',mode:2}),node('weave'),node('source')])).toBe(true);
 expect(()=>fieldorderWritable([node('setfield',{name:'setfield',mode:0}),node('source')])).toThrow(/straight from the decoder/);
 expect(()=>fieldorderWritable([node('hflip'),node('weave'),node('source')])).toThrow(/fieldorder after hflip/);
 expect(()=>requireFieldFlags('separatefields',[node('tmix'),node('telecine'),node('source')])).toThrow(/separatefields after tmix/);
 expect(()=>requireFieldFlags('separatefields',[node('tmix'),node('source')])).not.toThrow();
 for(const name of ['separatefields','weave','doubleweave','telecine','fieldorder','setfield','setparams'])expect(videoOperator(name)).toMatchObject({name,role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true});
 expect(videoOperator('setparams')!.colorProperties!({name:'setparams',mode:1,range:-1,colorPrimaries:-1,colorTrc:-1,colorspace:-1,chromaLocation:-1,alphaMode:-1} as never)).toEqual([]);
 expect(videoOperator('setparams')!.colorProperties!({name:'setparams',mode:-1,range:-1,colorPrimaries:-1,colorTrc:-1,colorspace:-1,chromaLocation:0,alphaMode:-1} as never)).toEqual(['chromaLocation']);
 expect(videoOperator('setparams')!.colorProperties!({name:'setparams',mode:-1,range:2,colorPrimaries:-1,colorTrc:1,colorspace:-1,chromaLocation:-1,alphaMode:-1} as never)).toEqual(['range','colorTrc']);
 // Frame colour property readers: vf_blackdetect.c color_range, vf_palettegen.c color_trc, the psnr/ssim/alphamerge range
 // warnings and vf_overlay.c alpha_mode.
 expect(Object.fromEntries(['blackdetect','palettegen','psnr','ssim','alphamerge','overlay','hflip','scale'].map(name=>[name,videoOperator(name)!.readsColorProperties]))).toEqual({blackdetect:['range'],palettegen:['colorTrc'],psnr:['range'],ssim:['range'],alphamerge:['range'],overlay:['alphaMode'],hflip:undefined,scale:undefined});
 // The readers of AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST downstream of the field filters check provenance.
 const setfield=node('setfield',{name:'setfield',mode:1});
 expect(()=>videoOperator('select')!.upstreamStep!({name:'select',expression:'1'} as never,[node('tmix'),setfield,node('source')],{format:'gray',width:4,height:4})).toThrow('select after tmix on frames with field flags set upstream is not implemented');
 expect(videoOperator('select')!.upstreamStep!({name:'select',expression:'1'} as never,[node('trim'),setfield,node('source')],{format:'gray',width:4,height:4})).toEqual({name:'select',expression:'1'});
 const yadif=(parity:number,deint:number)=>({name:'yadif',settings:{mode:0,parity,deint}}) as never;
 expect(()=>videoOperator('yadif')!.upstreamStep!(yadif(-1,0),[node('tmix'),setfield,node('source')],{format:'gray',width:4,height:4})).toThrow('yadif after tmix on frames with field flags set upstream is not implemented');
 expect(()=>videoOperator('yadif')!.upstreamStep!(yadif(0,1),[node('tmix'),setfield,node('source')],{format:'gray',width:4,height:4})).toThrow('yadif after tmix');
 expect(()=>videoOperator('yadif')!.upstreamStep!(yadif(1,0),[node('tmix'),setfield,node('source')],{format:'gray',width:4,height:4})).not.toThrow();
 expect(()=>videoOperator('bwdif')!.upstreamStep!({name:'bwdif',settings:{mode:1,parity:-1,deint:0}} as never,[node('tmix'),setfield,node('source')],{format:'gray',width:4,height:4})).toThrow('bwdif after tmix');
});
it('acts only on an EOF input status in separatefields, as vf_separatefields.c activate does',()=>{
 // Any other acknowledged status falls through to FF_FILTER_FORWARD_WANTED and FFERROR_NOT_READY: no output status.
 const EIO=-5;
 for(const wanted of [true,false]){
  const converter=createSeparatefieldsConverter<Held>(options({format:'gray',width:4,height:2})),queue=[{frame:{frame:frame('gray',4,4,1)},pts:0n}];
  let status:{status:number;pts:bigint|null}|null={status:EIO,pts:3n};
  const port={consume:()=>queue.shift()??null,acknowledge:()=>{if(queue.length)return null;const value=status;status=null;return value;}};
  expect(converter.activate(port,true).kind).toBe('frame');
  expect(converter.activate(port,wanted)).toEqual(wanted?{kind:'request'}:{kind:'not-ready'});
  expect(converter.activate(port,wanted)).toEqual(wanted?{kind:'request'}:{kind:'not-ready'});
  // A later EOF flushes the pending second field with prev + the EOF pts and ends with it.
  status={status:-541478725,pts:2n};
  const flushed=converter.activate(port,true);expect(flushed.kind==='frame'&&flushed.output.pts).toBe(2n);
  expect(converter.activate(port,true)).toEqual({kind:'status',status:-541478725,pts:2n});
  converter.dispose();
 }
});
