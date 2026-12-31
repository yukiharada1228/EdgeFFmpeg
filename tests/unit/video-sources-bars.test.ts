import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {VideoSourceError,barsColorRange,barsColorSpace,barsPixelFormats,drawBars,parseVideoSource,unportedVideoSourceNames,videoSourceFilterNames,videoSourcePictureBytes} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';

const parse=(name:string,options:string|null=null)=>parseVideoSource(name,options,'darwin-arm64');
const names=['smptebars','smptehdbars','pal75bars','pal100bars'] as const;
type Name=typeof names[number];
const shifts:Record<string,readonly [number,number]>={yuv420p:[1,1],yuv422p:[1,0],yuv440p:[0,1],yuv444p:[0,0],yuv410p:[2,2],yuv411p:[2,0]};

/*
 * Independent restatement. Each pattern is written as the ordered list of upstream draw_bar calls (colour, x, y, w, h), and a
 * pixel is then *queried* rather than painted: the last call whose clipped rectangle, mapped onto the plane, contains it wins.
 * The plane mapping follows draw_bar as read from vsrc_testsrc.c: x/y clamp to the last column/row, w/h to what is left
 * (never negative); chroma starts at x >> log2 and spans ceil(w / 2^log2); a call whose height clips to zero still sets its
 * first row (the unconditional memset before the copy loop).
 */
type Bar=readonly [readonly number[],number,number,number,number];
const ffalign=(x:number,a:number)=>Math.floor((x+a-1)/a)*a;
const idiv=(a:number,b:number)=>Math.trunc(a/b);
const Y=(y:number)=>[y,128,128];
function bars(name:Name,W:number,H:number,cw:number,ch:number):Bar[] {
 const out:Bar[]=[];
 const rainbow=[[180,128,128],[162,44,142],[131,156,44],[112,72,58],[84,184,198],[65,100,212],[35,212,114]];
 if(name==='pal75bars'||name==='pal100bars'){
  const colors=name==='pal75bars'?[[235,128,128],...rainbow.slice(1)]:[[235,128,128],[210,16,146],[170,166,16],[145,54,34],[106,202,222],[81,90,240],[41,240,110]];
  const rw=ffalign(idiv(W+7,8),cw);
  colors.forEach((c,i)=>out.push([c,i*rw,0,rw,H]));
  out.push([Y(16),7*rw,0,rw,H]);
  return out;
 }
 if(name==='smptebars'){
  const wob=[[35,212,114],Y(19),[84,184,198],Y(19),[131,156,44],Y(19),[180,128,128]];
  const rw=ffalign(idiv(W+6,7),cw),rh=ffalign(idiv(2*H,3),ch),wh=ffalign(idiv(3*H,4)-rh,ch),pw=ffalign(idiv(5*rw,4),cw),ph=H-wh-rh,top=rh+wh;
  for(let i=0;i<7;i++){out.push([rainbow[i]!,i*rw,0,rw,rh]);out.push([wob[i]!,i*rw,rh,rw,wh]);}
  const b0=3*pw,b1=ffalign(5*rw-b0,cw),pl=ffalign(idiv(rw,3),cw);
  out.push([[57,156,97],0,top,pw,ph],[Y(235),pw,top,pw,ph],[[44,171,147],2*pw,top,pw,ph],[Y(16),b0,top,b1,ph]);
  const x0=b0+b1;
  out.push([Y(7),x0,top,pl,ph],[Y(16),x0+pl,top,pl,ph],[Y(24),x0+2*pl,top,pl,ph],[Y(16),x0+3*pl,top,W-(x0+3*pl),ph]);
  return out;
 }
 const hd=[[180,128,128],[168,44,136],[145,147,44],[133,63,52],[63,193,204],[51,109,212],[28,212,120]];
 const dw=ffalign(idiv(W,8),cw),rh1=ffalign(idiv(7*H,12),ch),rw=ffalign(idiv(idiv(W+3,4)*3,7),cw),rh2=ffalign(idiv(H,12),ch);
 out.push([Y(104),0,0,dw,rh1]);
 hd.forEach((c,i)=>out.push([c,dw+i*rw,0,rw,rh1]));
 out.push([Y(104),dw+7*rw,0,W-(dw+7*rw),rh1]);
 const lw=dw+7*rw;
 out.push([[188,154,16],0,rh1,dw,rh2],[[57,156,97],dw,rh1,rw,rh2],[hd[0]!,dw+rw,rh1,6*rw,rh2],[[32,240,118],lw,rh1,W-lw,rh2]);
 const y2=rh1+rh2;
 out.push([[219,16,138],0,y2,dw,rh2],[[44,171,147],dw,y2,rw,rh2]);
 let x=dw+rw;
 for(let i=0;i<6*rw;i+=cw){out.push([Y(Math.floor(i*255/(6*rw))),x,y2,cw,rh2]);x+=cw;}
 out.push([[63,102,240],x,y2,W-x,rh2]);
 const y3=y2+rh2,h3=H-y3;
 const widths=[ffalign(idiv(3*rw,2),cw),ffalign(2*rw,cw),ffalign(idiv(5*rw,6),cw)],pl=ffalign(idiv(rw,3),cw);
 const bottom:[number,number][]=[[16,widths[0]!],[235,widths[1]!],[16,widths[2]!],[12,pl],[16,pl],[20,pl],[16,pl],[25,pl]];
 out.push([Y(49),0,y3,dw,h3]);
 x=dw;
 for(const [luma,width]of bottom){out.push([Y(luma),x,y3,width,h3]);x+=width;}
 out.push([Y(16),x,y3,lw-x,h3],[Y(49),lw,y3,W-lw,h3]);
 return out;
}
function restated(name:Name,format:string,W:number,H:number):Uint8Array {
 const [sw,sh]=shifts[format]!,list=bars(name,W,H,1<<sw,1<<sh);
 const planes=[[W,H,0,0],[Math.ceil(W/2**sw),Math.ceil(H/2**sh),sw,sh],[Math.ceil(W/2**sw),Math.ceil(H/2**sh),sw,sh]] as const;
 const out:number[]=[];
 planes.forEach(([pw,ph,lw,lh],plane)=>{
  // Clip each call once, in luma units, then map it onto this plane.
  const spans=list.map(([color,x,y,w,h])=>{
   const cx=Math.min(x,W-1),cy=Math.min(y,H-1),cwid=Math.max(Math.min(w,W-cx),0),chei=Math.max(Math.min(h,H-cy),0);
   const x0=Math.floor(cx/2**lw),y0=Math.floor(cy/2**lh);
   return {c:color[plane]!,x0,x1:x0+Math.ceil(cwid/2**lw),y0,y1:y0+Math.max(Math.ceil(chei/2**lh),1)};
  });
  for(let y=0;y<ph;y++)for(let x=0;x<pw;x++){
   let value=-1;
   for(let k=spans.length-1;k>=0;k--){const s=spans[k]!;if(x>=s.x0&&x<s.x1&&y>=s.y0&&y<s.y1){value=s.c;break;}}
   out.push(value);
  }
 });
 return Uint8Array.from(out.map(v=>{if(v<0)throw new Error('undrawn');return v;}));
}

it('declares the four bar sources with the shared options, the smptebars_pix_fmts list and BT.470BG MPEG-range tagging',()=>{
 for(const name of names){
  expect(videoSourceFilterNames).toContain(name);
  expect(unportedVideoSourceNames).not.toContain(name);
  const source=parse(name);
  expect([source.width,source.height,source.frameRate,source.timeBase,source.sampleAspectRatio,source.durationUs,source.frameCount,source.drawOnce,source.defaultFormat]).toEqual([320,240,{num:25,den:1},{num:1,den:25},{num:1,den:1},null,null,true,'yuv420p']);
  expect(source.nativeFormats).toEqual(['yuv420p','yuv422p','yuv440p','yuv444p','yuv410p','yuv411p']);
  expect(source.formats).toEqual(barsPixelFormats);
  // Shorthand: size, rate, duration, sar; aliases; the last value of a field wins.
  const positional=parse(name,'64x48:ntsc:0.5:3/2');
  expect([positional.width,positional.height,positional.frameRate,positional.durationUs,positional.sampleAspectRatio,positional.frameCount]).toEqual([64,48,{num:30000,den:1001},500000n,{num:3,den:2},15n]);
  const named=parse(name,'s=qcif:r=10:d=0.3:size=33x17:sar=2/4');
  expect([named.width,named.height,named.frameRate,named.frameCount,named.sampleAspectRatio]).toEqual([33,17,{num:10,den:1},3n,{num:2,den:4}]);
 }
 // Every instance the graph parser names negotiates AVCOL_SPC_BT470BG: ctx->name is never exactly "smptehdbars".
 expect([barsColorSpace,barsColorRange]).toEqual(['bt470bg','tv']);
});

it('fails with the native option statuses and refuses formats and options outside the port',()=>{
 const refuse=(name:string,options:string,status:number|null,message?:RegExp|string)=>{
  let error:unknown;try{parse(name,options);}catch(caught){error=caught;}
  expect(error,`${name}=${options}`).toBeInstanceOf(VideoSourceError);
  expect((error as VideoSourceError).status,`${name}=${options}`).toBe(status);
  if(message!==undefined)expect((error as Error).message).toMatch(message);
 };
 refuse('smptebars','c=red',8,"Error applying option 'c' to filter 'smptebars': Option not found");
 refuse('pal75bars','complement=1',8);
 refuse('smptehdbars','decimals=2',8);
 refuse('pal100bars','s=abc',234,/as image size/);
 refuse('smptebars','s=0x0',234);
 refuse('smptebars','s=40000x40000',234,/Picture size 40000x40000 is invalid/);
 refuse('smptehdbars','r=0',234);
 refuse('pal75bars','d=-2',222);
 refuse('smptebars','sar=1/0',222);
 refuse('smptebars','enable=1',176,/Timeline/);
 refuse('pal100bars','threads=2',null);
 refuse('smptebars','64x48:25:1:1:extra',234);
 for(const name of names)for(const format of ['rgb24','gray','nv12','yuvj420p','yuva420p','yuv420p10le'])expect(()=>parse(name,'s=8x8').renderer(format),`${name} ${format}`).toThrow(VideoSourceError);
 expect(()=>drawBars('smptebars','rgb24',8,8)).toThrow(/not implemented/);
});

it('draws every bar source in every format like the independent draw_bar restatement, at odd, tiny and large sizes',()=>{
 const sizes=[[1,1],[2,1],[1,2],[2,2],[3,3],[5,3],[3,5],[4,4],[7,13],[8,6],[9,9],[13,7],[16,12],[17,5],[31,29],[33,17],[64,48],[101,57],[130,67],[320,240],[719,479]] as const;
 let checked=0;
 for(const name of names)for(const format of barsPixelFormats)for(const [w,h]of sizes){
  const actual=drawBars(name,format,w,h),expected=restated(name,format,w,h);
  expect(actual.length,`${name} ${format} ${w}x${h}`).toBe(expected.length);
  const at=actual.findIndex((value,i)=>value!==expected[i]);
  expect(at,`${name} ${format} ${w}x${h}: first difference`).toBe(-1);
  checked++;
 }
 expect(checked).toBe(names.length*barsPixelFormats.length*sizes.length);
});

it('matches hand-read upstream values at 320x240 yuv420p',()=>{
 const luma=(name:Name,x:number,y:number)=>drawBars(name,'yuv420p',320,240)[y*320+x];
 const chroma=(name:Name,plane:1|2,x:number,y:number)=>drawBars(name,'yuv420p',320,240)[320*240+(plane-1)*160*120+y*160+x];
 // pal75bars/pal100bars: r_w = FFALIGN(327/8, 2) = 40, eight bars.
 expect([0,40,80,120,160,200,240,280].map(x=>luma('pal75bars',x,0))).toEqual([235,162,131,112,84,65,35,16]);
 expect([0,40,80,120,160,200,240,280].map(x=>luma('pal100bars',x,239))).toEqual([235,210,170,145,106,81,41,16]);
 expect([0,20,40].map(x=>chroma('pal100bars',1,x,0))).toEqual([128,16,166]);
 // smptebars: r_w = 46, r_h = 160, w_h = 20, p_w = 58, p_h = 60; the pluge starts at 5*46 = 230 with 16-pixel pulses.
 expect([0,46,92,138,184,230,276].map(x=>luma('smptebars',x,0))).toEqual([180,162,131,112,84,65,35]);
 expect([0,46,92,138,184,230,276].map(x=>luma('smptebars',x,170))).toEqual([35,19,84,19,131,19,180]);
 expect([0,58,116,174,230,246,262,278,319].map(x=>luma('smptebars',x,239))).toEqual([57,235,44,16,7,16,24,16,16]);
 // smptehdbars: d_w = 40, r_h = 140, r_w = FFALIGN(240/7, 2) = 34; rows at 140 and 160, the bottom row from 180.
 expect([0,40,74,108,142,176,210,244,278].map(x=>luma('smptehdbars',x,0))).toEqual([104,180,168,145,133,63,51,28,104]);
 expect([0,40,74,278].map(x=>luma('smptehdbars',x,150))).toEqual([188,57,180,32]);
 expect([0,40,74,75,76,277,278].map(x=>luma('smptehdbars',x,170))).toEqual([219,44,0,0,2,252,63]);
 expect([0,40,92,160,188,200,212,224,236,248,278].map(x=>luma('smptehdbars',x,239))).toEqual([49,16,235,16,12,16,20,16,25,16,49]);
});

it('sizes the bar-only formats like rawvideo packets and plans bar commands without opening refused outputs',async()=>{
 for(const [format,w,h,bytes]of [['yuv440p',5,3,5*3+2*5*2],['yuv410p',5,3,15+2*2*1],['yuv411p',5,3,15+2*2*3],['yuv410p',1,1,3]] as const)expect(videoSourcePictureBytes(format,w,h)).toBe(bytes);
 for(const format of ['yuv420p','yuv422p','yuv444p']){
  expect(videoSourcePictureBytes(format,9,7)).toBeNull();
  expect(drawBars('smptebars',format,9,7).length).toBe(pixelLayout(format,9,7).bytes);
 }
 for(const format of ['yuv440p','yuv410p','yuv411p'])expect(drawBars('pal75bars',format,9,7).length).toBe(videoSourcePictureBytes(format,9,7));
 let opened=0;const written:Uint8Array[]=[];
 const filesystem:VirtualFileSystem={async openRead(){throw new Error('unused');},async openWrite(){opened++;return {async write(data:Uint8Array){written.push(data.slice());},async commit(){},async abort(){}};}};
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:4,maxCpuTimeMs:10000}});
 for(const [args,status]of [
  [['-filter_complex','smptebars=d=0.04','-pix_fmt','rgb24','-f','rawvideo','/o'],1],[['-f','lavfi','-i','smptebars=d=0.04','-pix_fmt','yuv440p','-f','rawvideo','/o'],1],[['-f','lavfi','-i','pal75bars','-f','rawvideo','/o'],1],
  [['-f','lavfi','-i','smptehdbars=d=0.04,negate','-f','rawvideo','/o'],1],[['-f','lavfi','-i','smptebars=c=red','-f','rawvideo','/o'],8],[['-filter_complex','pal100bars=s=8x8:d=0.04','-pix_fmt','+rgb24','-f','rawvideo','/o'],234]
 ] as const){
  const result=await ffmpeg.exec(args);
  expect(result.exitCode,args.join(' ')).toBe(status);
 }
 expect(opened).toBe(0);
 // Two frames of the draw-once picture in a bar-only format, written as drawn.
 const run=await ffmpeg.exec(['-filter_complex','smptehdbars=s=9x7:r=25:d=0.08','-pix_fmt','yuv411p','-f','rawvideo','/o']);
 expect(run.exitCode,JSON.stringify(run.diagnostics)).toBe(0);
 const picture=drawBars('smptehdbars','yuv411p',9,7),all=Uint8Array.from(written.flatMap(chunk=>[...chunk]));
 expect(all.length).toBe(2*picture.length);
 expect([...all.subarray(0,picture.length)]).toEqual([...picture]);
 expect([...all.subarray(picture.length)]).toEqual([...picture]);
 // Cancellation before the output opens.
 const controller=new AbortController();controller.abort();
 const before=opened,cancelled=await ffmpeg.exec(['-f','lavfi','-i','smptebars=d=1','-f','rawvideo','/o2'],{signal:controller.signal});
 expect(cancelled.exitCode).not.toBe(0);expect(opened).toBe(before);
});
