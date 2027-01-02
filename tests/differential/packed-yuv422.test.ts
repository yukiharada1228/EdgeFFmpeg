import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {convertVideoFrame,resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
const ffmpeg=resolve('.build/reference/ffmpeg');
const packed=['yuyv422','uyvy422','yvyu422'] as const;
const partners=['yuv420p','yuv422p','yuv444p','gray','rgb24','rgba'] as const;
const scalers=['bicubic','bilinear','fast_bilinear','neighbor'] as const;
/** LCG noise with regular extremes, so clipping and range conversion are reached. */
function samples(format:string,width:number,height:number,frames:number,salt:number):Uint8Array{
 let seed=salt*7919+17;return Uint8Array.from({length:pixelLayout(format,width,height).bytes*frames},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%9===0?0:i%9===4?255:i%23===5?16:i%29===7?235:seed>>>24;});
}
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4093));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<25,maxBufferBytes:1<<21,maxPendingPackets:16,maxCpuTimeMs:60000}});
const media=()=>createMediaBackend({pixelArithmetic:referencePixelArithmetic()});
/** Runs one command on Native (to a file) and on the media backend; returns both outputs. */
async function compare(root:string,input:Uint8Array,before:readonly string[],after:readonly string[],global:readonly string[]=[]){
 const file=join(root,'input.raw'),out=join(root,'native.out');writeFileSync(file,input);rmSync(out,{force:true});
 const native=spawnSync(ffmpeg,['-y','-v','error',...global,...before,'-i',file,...after,out],{timeout:20000});
 const sink=collectingOutput();const result=await frontend(new Map([['/in',input]]),media(),()=>sink.output).exec(['-y',...global,...before,'-i','/in',...after,'/out']);
 return {native:{status:native.status,stderr:String(native.stderr),bytes:existsSync(out)?readFileSync(out):Buffer.alloc(0)},edge:{result,bytes:Buffer.from(sink.bytes()),committed:sink.committed}};
}
const expectSame=(run:Awaited<ReturnType<typeof compare>>,label:string)=>{
 expect(run.native.status,label+run.native.stderr).toBe(0);expect(run.edge.result.exitCode,label+JSON.stringify(run.edge.result.diagnostics)).toBe(0);
 expect(run.edge.committed,label).toBe(true);expect(run.edge.bytes.equals(run.native.bytes),label).toBe(true);
};
const raw=(format:string,width:number,height:number)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
it('demuxes, decodes, encodes, copies and hashes the packed 4:2:2 layouts like native (rawvideo, framecrc, framemd5)',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-packed-identity-'));let count=0;
 try{
  for(const format of packed)for(const [width,height]of [[8,6],[7,5],[33,17],[2,1],[1,1]] as const){
   const input=samples(format,width,height,3,width*height+format.length);
   for(const after of [['-f','rawvideo'],['-c:v','copy','-f','rawvideo'],['-f','framecrc'],['-c','copy','-f','framecrc'],['-f','framemd5'],['-bitexact','-f','framemd5'],['-frames:v','2','-f','framecrc'],['-ss','0.04','-f','framemd5'],['-r','10','-f','rawvideo'],['-pix_fmt',format,'-f','rawvideo'],['-vf','null,copy,format='+format,'-f','rawvideo']]){
    expectSame(await compare(root,input,raw(format,width,height),after),`${format}/${width}x${height}/${after.join(' ')}`);count++;
   }
  }
  expect(count).toBe(3*5*11);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('converts between the packed layouts and yuv420p/yuv422p/yuv444p/gray/rgb24/rgba at unchanged size through -pix_fmt, -vf format and chains',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-packed-unscaled-'));let count=0;
 try{
  const pairs=[...packed.flatMap(format=>partners.flatMap(other=>[[format,other],[other,format]] as const)),...packed.flatMap(format=>packed.filter(other=>other!==format).map(other=>[format,other] as const))];
  for(const [source,target]of pairs)for(const [width,height]of [[8,6],[16,4],[34,10],[2,2],[7,6],[10,5]] as const){
   // Odd output widths into a packed layout and odd heights through yuyvtoyuv420/uyvytoyuv420 are refused (see the refusal test).
   if(packed.includes(target as 'yuyv422')&&width%2)continue;
   if((source==='yuyv422'||source==='uyvy422')&&target==='yuv420p'&&height%2)continue;
   const input=samples(source,width,height,2,width*3+height+source.length);
   for(const after of [['-pix_fmt',target,'-f','rawvideo'],['-vf',`format=${target}`,'-f','framemd5'],['-vf',`null,format=pix_fmts=${target},vflip`,'-f','rawvideo']]){
    expectSame(await compare(root,input,raw(source,width,height),after),`${source}->${target}/${width}x${height}/${after.join(' ')}`);count++;
   }
  }
  expect(count).toBe((42*6-24-2)*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it('scales with -s under default bicubic and -sws_flags bilinear, fast_bilinear and neighbor in both directions like native',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-packed-scaled-'));let count=0;
 try{
  const pairs=[...packed.flatMap(format=>partners.flatMap(other=>[[format,other],[other,format]] as const)),['yuyv422','yvyu422'],['uyvy422','yuyv422'],['yvyu422','uyvy422']] as const;
  // Same size (the flags choose the chroma filters and, for neighbor/fast_bilinear, the LQ interleaver), up, down, mixed, and
  // geometries that keep fast_bilinear (srcW >= 8, dstW > 8) or downgrade it to bilinear.
  for(const [source,target]of pairs)for(const scaler of scalers)for(const [sw,sh,dw,dh]of [[16,8,16,8],[16,8,24,12],[16,8,10,4],[16,8,12,17],[8,6,4,12],[18,10,34,5]] as const){
   if(sw===dw&&sh===dh&&source==='yuv420p'&&(target==='yuyv422'||target==='uyvy422')&&(scaler==='neighbor'||scaler==='fast_bilinear'))continue;// thread-dependent, below
   const input=samples(source,sw,sh,2,sw*dw+sh*dh+source.length+scaler.length);
   const after=[...(scaler==='bicubic'&&count%2===0?[]:['-sws_flags',scaler]),'-s',`${dw}x${dh}`,'-pix_fmt',target,'-f','rawvideo'];
   expectSame(await compare(root,input,raw(source,sw,sh),after),`${source}->${target}/${scaler}/${sw}x${sh}->${dw}x${dh}`);count++;
  }
  expect(count).toBe(39*4*6-4);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it('models graph.c slices: the LQ interleaver under pinned -filter_threads and slice-independent rows elsewhere',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-packed-threads-'));let count=0;
 try{
  for(const [source,target,scaler]of [['yuv420p','yuyv422','neighbor'],['yuv420p','uyvy422','fast_bilinear'],['yuv420p','yuyv422','bicubic'],['yuyv422','yuv420p','bicubic'],['uyvy422','yuv420p','neighbor'],['yvyu422','yuv420p','bilinear'],['rgb24','uyvy422','bilinear'],['yuyv422','rgba','fast_bilinear'],['yuv422p','yvyu422','bicubic']] as const)for(const [width,height]of [[64,70],[50,38],[96,2],[20,30]] as const){
   const input=samples(source,width,height,1,width*7+height);
   for(const threads of ['1','3','8','10']){expectSame(await compare(root,input,raw(source,width,height),['-sws_flags',scaler,'-pix_fmt',target,'-f','rawvideo'],['-filter_threads',threads]),`${source}->${target}/${scaler}/${width}x${height}/${threads}`);count++;}
  }
  expect(count).toBe(9*4*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('runs packed links through format, vflip, null, copy and scale on the linear chain (CLI and plan API) and converts for other operators',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-packed-filters-'));let count=0;
 const chains=['null','copy','vflip','format=yuyv422|uyvy422|yvyu422,vflip','scale=12:6','scale=16:12,format=yuv420p','vflip,scale=6:10,vflip','hflip','crop=4:4:2:2','negate','format=gray,scale=10:4','scale=8:6,format=uyvy422'];
 try{
  for(const format of packed)for(const [width,height]of [[8,6],[16,10]] as const){
   const input=samples(format,width,height,2,width*height+format.length),frameBytes=pixelLayout(format,width,height).bytes;
   for(const chain of chains){
    const label=`${format}/${width}x${height}/${chain}`,run=await compare(root,input,raw(format,width,height),['-vf',chain,'-f','rawvideo']);expectSame(run,label);
    if(!['hflip','crop=4:4:2:2','negate'].includes(chain)){
     // The plan API on the same frames: the linear path without the CLI.
     const plan=compileVideoFilterChain(chain).plan(format,width,height,{arithmetic:referencePixelArithmetic()});
     const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<16}));
     expect(Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<20}).planes)).equals(run.native.bytes),label).toBe(true);plan.dispose();
    }
    count++;
   }
  }
  // Packed targets after filters on other layouts: -vf then -pix_fmt, and format= lists that pick a packed member.
  for(const source of ['yuv420p','rgb24','gray'] as const)for(const after of [['-vf','hflip','-pix_fmt','yvyu422'],['-vf','format=uyvy422|yuyv422'],['-vf','scale=16:12,format=uyvy422'],['-vf','format=yuyv422,vflip','-f','framemd5']]){
   expectSame(await compare(root,samples(source,8,6,2,source.length),raw(source,8,6),[...after,...(after.includes('-f')?[]:['-f','rawvideo'])]),`${source}/${after.join(' ')}`);count++;
  }
  expect(count).toBe(3*2*chains.length+12);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches the scalar (-cpuflags 0) profile for bicubic conversions and the swscale API on padded strides',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-packed-scalar-'));let count=0;
 try{
  const backend=createMediaBackend({pixelArithmetic:'scalar'});
  for(const [source,target]of [['yuyv422','yuv420p'],['uyvy422','rgb24'],['yvyu422','yuv444p'],['yuv420p','yuyv422'],['rgba','uyvy422'],['gray','yvyu422'],['yuyv422','uyvy422']] as const)for(const size of [null,'12x9','24x6'] as const){
   const input=samples(source,16,8,1,source.length*5),file=join(root,'in.raw');writeFileSync(file,input);
   const args=[...raw(source,16,8)],after=[...(size?['-s',size]:[]),'-pix_fmt',target,'-f','rawvideo'];
   const native=spawnSync(ffmpeg,['-v','error','-cpuflags','0',...args,'-i',file,...after,'-'],{timeout:20000});expect(native.status).toBe(0);
   const sink=collectingOutput(),result=await frontend(new Map([['/in',input]]),backend,()=>sink.output).exec(['-cpuflags','0',...args,'-i','/in',...after,'/out']);
   expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()).equals(native.stdout),`${source}->${target}/${size}`).toBe(true);count++;
  }
  // convertVideoFrame/resizeVideoFrame on frames whose rows carry padding.
  for(const [source,target,dw,dh,scaler]of [['yuyv422','yuv420p',10,6,'bicubic'],['uyvy422','rgba',10,6,'bilinear'],['yuv444p','yvyu422',16,9,'neighbor'],['rgb24','yuyv422',10,6,'fast_bilinear'],['yvyu422','gray',18,12,'fast_bilinear']] as const){
   const [width,height]=[10,6],input=samples(source,width,height,1,source.length*13+target.length),file=join(root,'in.raw');writeFileSync(file,input);
   const native=spawnSync(ffmpeg,['-v','error',...raw(source,width,height),'-i',file,'-sws_flags',scaler,'-s',`${dw}x${dh}`,'-pix_fmt',target,'-f','rawvideo','-'],{timeout:20000});expect(native.status).toBe(0);
   const layout=pixelLayout(source,width,height),planes=layout.planes.map(plane=>{const stride=plane.rowBytes+6,data=new Uint8Array(stride*plane.height).fill(0xa5);for(let y=0;y<plane.height;y++)data.set(input.subarray(plane.offset+y*plane.rowBytes,plane.offset+(y+1)*plane.rowBytes),y*stride);return {data,stride};});
   const frame={width,height,pixelFormat:source,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
   const output=dw===width&&dh===height?convertVideoFrame(frame,target,{maxFrameBytes:1<<16,scaler}):resizeVideoFrame(frame,dw,dh,{maxFrameBytes:1<<16,outputPixelFormat:target,scaler});
   expect(output.pixelFormat).toBe(target);expect(output.pts).toEqual({value:3n,timeBase:{num:1n,den:25n}});expect(Buffer.concat(output.planes).equals(native.stdout),`${source}->${target}`).toBe(true);count++;
  }
  expect(count).toBe(7*3+5);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses undefined geometry, host-dependent slicing, unsupported flags and unported consumers before any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-packed-refuse-'));let count=0;
 try{
  const even=samples('yuyv422',8,6,2,5),odd=samples('yuv420p',7,6,2,5),short=samples('yuyv422',8,5,2,5),tall=samples('yuv420p',20,30,1,5);
  const files=new Map([['/in',even],['/odd',odd],['/short',short],['/tall',tall],['/even420',samples('yuv420p',8,6,2,6)]]);
  const packedInput=[...raw('yuyv422',8,6),'-i','/in'];
  const timed=createTimedVideoBackend({storage:()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(){},async close(){records.clear();}};},limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler:'pull'}});
  const cases:readonly (readonly [string,readonly string[],RegExp,ExecutionBackend?])[]=[
   ['odd packed width -pix_fmt',[...raw('yuv420p',7,6),'-i','/odd','-pix_fmt','yuyv422','-f','rawvideo','/out'],/odd output width/],
   ['odd packed width format',[...raw('yuv420p',7,6),'-i','/odd','-vf','format=uyvy422','-f','rawvideo','/out'],/odd output width/],
   ['odd packed width -s',[...packedInput,'-s','7x6','-f','rawvideo','/out'],/odd output width/],
   ['odd height yuyvtoyuv420',[...raw('yuyv422',8,5),'-i','/short','-pix_fmt','yuv420p','-f','rawvideo','/out'],/odd height/],
   ['host thread count',[...raw('yuv420p',20,30),'-i','/tall','-sws_flags','neighbor','-pix_fmt','uyvy422','-f','rawvideo','/out'],/host filter thread count/],
   ['unknown flag',[...packedInput,'-sws_flags','point','-pix_fmt','yuv420p','-f','rawvideo','/out'],/-sws_flags point is not implemented/],
   ['other algorithm',[...packedInput,'-sws_flags','area','-s','4x4','-f','rawvideo','/out'],/-sws_flags area is not implemented/],
   ['flag combination',[...packedInput,'-sws_flags','bilinear+accurate_rnd','-pix_fmt','yuv420p','-f','rawvideo','/out'],/not implemented/],
   ['flags on planar pairs',[...raw('yuv420p',7,6),'-i','/odd','-sws_flags','bilinear','-s','4x4','-f','rawvideo','/out'],/packed 4:2:2 .* conversions only/],
   ['flags with -vf',[...packedInput,'-sws_flags','neighbor','-vf','scale=4:4','-f','rawvideo','/out'],/together with -vf/],
   ['nv12 target',[...packedInput,'-pix_fmt','nv12','-f','rawvideo','/out'],/conversion is not implemented/],
   ['unported filter',[...packedInput,'-vf','il','-f','rawvideo','/out'],/il input negotiates yuyv422, which is not implemented/],
   ['unported after format',[...raw('yuv420p',8,6),'-i','/even420','-vf','format=yuyv422,field','-f','rawvideo','/out'],/field input negotiates yuyv422/],
   ['ffv1',[...packedInput,'-c:v','ffv1','-f','framecrc','/out'],/FFV1 input pixel format yuyv422/],
   ['matroska',[...packedInput,'-c:v','rawvideo','-bitexact','-f','matroska','/out'],/Matroska rawvideo output/],
   ['graph path',[...packedInput,'-filter_complex','[0:v]hflip[o]','-map','[o]','-f','rawvideo','/out'],/negotiates yuyv422, which is not implemented/],
   ['timed path',[...packedInput,'-vf','vflip','-fps_mode','passthrough','-c:v','rawvideo','-f','framecrc','/out'],/yuyv422/,timed],
  ];
  for(const [label,args,message,backend]of cases){
   let opened=0;const result=await frontend(files,backend??media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...args]);
   expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toMatch(message);count++;
  }
  // il and field run natively on the packed link.
  for(const vf of ['il','format=yuyv422,field']){writeFileSync(join(root,'even.raw'),samples('yuyv422',8,6,2,7));const native=spawnSync(ffmpeg,['-v','error',...raw('yuyv422',8,6),'-i',join(root,'even.raw'),'-vf',vf,'-f','rawvideo','-'],{timeout:20000});expect(native.status,vf).toBe(0);count++;}
  // Native runs the odd-width, thread-dependent and flagged-planar forms (this port refuses them rather than guessing), rejects an
  // unknown sws_flags name with 234 after opening its output, and crashes on the odd-height yuyvtoyuv420 slice.
  for(const [file,format,size,args,status]of [['odd.raw','yuv420p','7x6',['-pix_fmt','yuyv422'],0],['tall.raw','yuv420p','20x30',['-sws_flags','neighbor','-pix_fmt','uyvy422'],0],['odd.raw','yuv420p','7x6',['-sws_flags','bilinear','-s','4x4'],0],['in.raw','yuyv422','8x6',['-sws_flags','point','-pix_fmt','yuv420p'],234]] as const){
   writeFileSync(join(root,file),files.get('/'+file.replace('.raw',''))!);
   const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size',size,'-i',join(root,file),...args,'-f','rawvideo','-'],{timeout:20000});expect(native.status,args.join(' ')).toBe(status);count++;
  }
  // Before -i the option lands in the input group's sws_dict, which no scaler reads: Native and this port keep bicubic.
  expectSame(await compare(root,even,['-sws_flags','neighbor',...raw('yuyv422',8,6)],['-s','12x9','-pix_fmt','rgb24','-f','rawvideo']),'input-group sws_flags');count++;
  expectSame(await compare(root,even,raw('yuyv422',8,6),['-sws_flags','bicubic','-s','12x9','-pix_fmt','rgb24','-f','rawvideo']),'explicit bicubic');count++;
  // yuv4mpegpipe refuses packed layouts in Native with its own message and status.
  const y4m=await compare(root,even,raw('uyvy422',8,6),['-f','yuv4mpegpipe']);expect(y4m.native.status).toBe(183);expect(y4m.edge.result.exitCode).toBe(183);expect(y4m.edge.committed).toBe(false);count++;
  expect(count).toBe(cases.length+2+4+3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
