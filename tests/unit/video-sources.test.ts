import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {VideoSourceError,parseVideoSource,videoSourceFrameCount} from '@edge-ffmpeg/avfilter';
import type {VideoSourceDefinition} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {formatG} from '../../packages/avfilter/src/video-source/options.js';
import {videoSourceOutputFrames,wantsVideoSourceGraph} from '../../packages/avformat/src/video-source-output.js';

const parse=(name:string,options:string|null=null)=>parseVideoSource(name,options,'darwin-arm64');
function refuse(name:string,options:string,failure:string,status:number|null,message?:string|RegExp):void {
 let error:unknown;
 try{parse(name,options);}catch(caught){error=caught;}
 expect(error,`${name}=${options}`).toBeInstanceOf(VideoSourceError);
 expect([(error as VideoSourceError).failure,(error as VideoSourceError).status],`${name}=${options}`).toEqual([failure,status]);
 if(message!==undefined)expect((error as Error).message).toMatch(message);
}
function frame(source:VideoSourceDefinition,format:string,index:bigint):Uint8Array {
 const output=new Uint8Array(pixelLayout(format,source.width,source.height).bytes);
 source.renderer(format)(index,output);
 return output;
}

it('parses the shared size, rate, duration and sar options, aliases, shorthand order and the per-source options like opt.c',()=>{
 const defaults=parse('color');
 expect([defaults.width,defaults.height,defaults.frameRate,defaults.timeBase,defaults.sampleAspectRatio,defaults.durationUs,defaults.frameCount]).toEqual([320,240,{num:25,den:1},{num:1,den:25},{num:1,den:1},null,null]);
 expect(defaults.values.color).toEqual([0,0,0,255]);
 // color shorthand: color, size, rate, duration, sar (aliases skipped).
 const positional=parse('color','red:qcif:ntsc:0.5:3/2');
 expect([positional.values.color,positional.width,positional.height,positional.frameRate,positional.durationUs,positional.sampleAspectRatio]).toEqual([[255,0,0,255],176,144,{num:30000,den:1001},500000n,{num:3,den:2}]);
 // testsrc shorthand: size, rate, duration, sar, decimals; the last value of a field wins.
 const test=parse('testsrc','64x32:10:2:1:3:n=4:size=80x40');
 expect([test.width,test.height,test.frameRate,test.durationUs,test.values.decimals]).toEqual([80,40,{num:10,den:1},2000000n,4]);
 expect(parse('testsrc','n=2.5').values.decimals).toBe(2);
 expect(parse('testsrc','n=3.5').values.decimals).toBe(4);
 expect(parse('testsrc','decimals=max').values.decimals).toBe(17);
 // Rates: av_parse_video_rate reduces; the time base is its inverse.
 expect(parse('color','r=60/2').timeBase).toEqual({num:1,den:30});
 expect(parse('color','r=0.5').timeBase).toEqual({num:2,den:1});
 expect(parse('color','r=pal').frameRate).toEqual({num:25,den:1});
 // sar: an sscanf pair is kept unreduced; other values go through the expression and double_to_rational.
 expect(parse('color','sar=2/4').sampleAspectRatio).toEqual({num:2,den:4});
 expect(parse('color','sar=0.75').sampleAspectRatio).toEqual({num:3,den:4});
 expect(parse('color','sar=3').sampleAspectRatio).toEqual({num:3,den:1});
 expect(parse('color','sar=0').sampleAspectRatio).toEqual({num:0,den:1});
 expect(parse('color','sar=1/3*2').sampleAspectRatio).toEqual({num:2,den:3});
 // Booleans: name lists case-insensitively, strtol otherwise, the empty string converting to 0.
 for(const [text,value]of [['true',1],['YES',1],['on',1],['Enabled',1],['false',0],['No',0],['off',0],['1',0+1],[' 0',0],['',0],['+1',1]] as const)expect(parse('rgbtestsrc',`co=${text}`).values.complement,text).toBe(value);
 // Durations: -1 and other negatives down to -1 µs are endless; zero has no frames.
 expect(parse('nullsrc','d=-0.000001').durationUs).toBeNull();
 expect(parse('nullsrc','d=0').frameCount).toBe(0n);
 expect(parse('nullsrc','d=1ms:r=1000').frameCount).toBe(1n);
 // Colors: av_parse_color names, hex with alpha and the @ suffixes.
 expect(parse('color','c=DarkSlateBlue@0x80').values.color).toEqual([0x48,0x3d,0x8b,0x80]);
 expect(parse('color','c=#11223344').values.color).toEqual([0x11,0x22,0x33,0x44]);
 expect(parse('color','c=0xff8000@0.5').values.color).toEqual([255,128,0,127]);
});

it('fails with the native statuses and messages, and refuses the unported forms explicitly',()=>{
 refuse('color','c=foo','invalid',234,/Unable to parse "c" option value "foo" as color/);
 refuse('color','s=abc','invalid',234,/as image size/);
 refuse('color','s=0x0','invalid',234);
 refuse('testsrc','s=none','invalid',234);
 refuse('testsrc','s=40000x40000','invalid',234,/Picture size 40000x40000 is invalid/);
 refuse('color','r=0','invalid',234,/as video rate/);
 refuse('testsrc','n=18','range',222,"Value 18.000000 for parameter 'n' out of range [0 - 17]; Error applying option 'n' to filter 'testsrc': Result too large");
 refuse('testsrc','n=foo(','invalid',234,/Unable to parse "n" option value "foo\("/);
 refuse('testsrc','n=0/0','invalid',234);
 refuse('color','sar=1/0','range',222,"Value inf for parameter 'sar' out of range [0 - 2.14748e+09]; Error applying option 'sar' to filter 'color': Result too large");
 refuse('color','sar=-1/2','range',222,/Value -0.500000 for parameter 'sar'/);
 refuse('color','sar=0/0','invalid',234);
 refuse('color','d=-2','range',222,/Value -2.000000 for parameter 'd' out of range \[-1e-06 - 9.22337e\+12\]/);
 refuse('color','d=x','invalid',234,/as duration/);
 refuse('rgbtestsrc','co=maybe','invalid',234,/as boolean/);
 refuse('rgbtestsrc','co=2','invalid',234,/as boolean/);
 refuse('rgbtestsrc','co=1x','invalid',234,/as boolean/);
 refuse('color','bogus=1','option-not-found',8,"Error applying option 'bogus' to filter 'color': Option not found");
 refuse('color','enable=1','not-implemented-in-ffmpeg',176,/Timeline/);
 refuse('color','d=1:red','invalid',234,/No option name near 'red'/);
 refuse('color','threads=2','unsupported',null);
 refuse('color','c=random','unsupported',null,/random colors/);
 refuse('color','c=#BikeShed@0.5','unsupported',null);
 refuse('testsrc2','d=1','unsupported',null,/testsrc2 is not implemented/);
 refuse('zoneplate','','unsupported',null,/zoneplate is not implemented/);
 refuse('yuvtestsrc','','unsupported',null,/yuvtestsrc is not implemented/);
 // Formats outside the rendered set are refused when the renderer is requested.
 expect(()=>parse('color').renderer('argb')).toThrow(/not implemented/);
 expect(()=>parse('rgbtestsrc').renderer('rgb565le')).toThrow(/aborts the pinned Native reference/);
 expect(()=>parse('testsrc').renderer('yuv420p')).toThrow(VideoSourceError);
 expect(()=>parse('nullsrc').renderer('pal8')).toThrow(VideoSourceError);
 expect(formatG(2147483647)).toBe('2.14748e+09');
});

it('counts the frames before EOF like a brute-force av_rescale_q loop over the activate check',()=>{
 const rescale=(pts:bigint,num:bigint,den:bigint)=>(pts*num*1000000n+den/2n)/den;
 for(const [num,den]of [[1,25],[1001,30000],[2,1],[1,1000],[7,3],[1,30],[3,1000000],[100000,1]] as const)for(const duration of [0n,1n,39999n,40000n,40001n,100000n,1000000n,1234567n,7000000n]){
  let count=0n;while(rescale(count,BigInt(num),BigInt(den))<duration)count++;
  expect(videoSourceFrameCount(duration,{num,den}),`${num}/${den} ${duration}`).toBe(count);
 }
 // The output stages: trim's rounded duration (0 disables it), check_recording_time and -frames.
 const simulate=(frames:bigint|null,num:number,den:number,recording:bigint|null,max:bigint|null)=>{
  const tb=BigInt(num)*1000000n,limit=recording===null?0n:(recording*BigInt(den)+tb/2n)/tb;let kept=0n;
  for(let i=0n;frames===null?i<100000n:i<frames;i++){
   if(recording!==null&&(limit>0n&&i>=limit||i*tb>=recording*BigInt(den)))break;
   if(max!==null&&kept>=max)break;kept++;
  }
  return kept;
 };
 for(const [num,den]of [[1,25],[1001,30000],[2,1],[1,7]] as const)for(const frames of [null,0n,3n,50n])for(const recording of [null,0n,1n,10000n,39999n,40000n,40001n,200000n,2500000n])for(const max of [null,0n,2n,40n]){
  if(frames===null&&recording===null&&max===null){expect(videoSourceOutputFrames(null,{num,den},null,null)).toBeNull();continue;}
  expect(videoSourceOutputFrames(frames,{num,den},recording,max),`${num}/${den} ${frames} ${recording} ${max}`).toBe(simulate(frames,num,den,recording,max));
 }
});

it('draws testsrc like an independent closed-form restatement of the bars, circle, gradient line and seconds counter',()=>{
 const segments:Record<number,string>={0:'abcdef',1:'bc',2:'abged',3:'abgcd',4:'fgbc',5:'afgcd',6:'afgedc',7:'abc',8:'abcdefg',9:'abcdfg'};
 for(const [width,height,num,den,decimals,index]of [[320,240,1,25,0,0],[320,240,1,25,0,37],[160,120,1,10,2,123],[96,48,1001,30000,3,4567],[79,40,1,1,0,9],[17,5,1,1,0,2],[1,1,1,25,0,3],[200,100,1,30,5,98765],[96,48,100000,1,0,250]] as const){
  const source=parse('testsrc',`s=${width}x${height}:r=${den}/${num}:n=${decimals}`),data=frame(source,'rgb24',BigInt(index));
  const px=(x:number,y:number)=>[data[(y*width+x)*3]!,data[(y*width+x)*3+1]!,data[(y*width+x)*3+2]!];
  const radius=Math.trunc((width+height)/4),line=Math.trunc(height*3/4),lines=Math.trunc(height/8),seg=Math.trunc(width/80);
  const digits=seg>=1&&height>=13*seg,dx0=width-Math.trunc((width-seg*64)/2),dy0=Math.trunc((height-seg*13)/2);
  // The seconds counter: floor(index * tb * 10^decimals), with index * tb.num in unsigned 32 bits.
  const ticks=BigInt.asUintN(32,BigInt(index)*BigInt(num)),second=ticks*10n**BigInt(decimals)/BigInt(den);
  const time=num/den*index*10**decimals,text=second.toString(),shown=digits&&time<2147483647?text.slice(-8):'';
  const inDigits=(x:number,y:number)=>shown.length>0&&y>=dy0&&y<dy0+13*seg&&x<dx0&&x>=dx0-8*seg*shown.length;
  // Gradient: grad(x) = g0 + x*floor(1536/w) + floor(x*(1536%w)/1536), modulo 1536, with g0 in unsigned 32-bit arithmetic.
  const g0=Number(BigInt.asUintN(32,256n*BigInt(index)*BigInt(num))/BigInt(den)%1536n);
  const gradient=(x:number)=>{const g=(g0+x*Math.trunc(1536/width)+Math.trunc(x*(1536%width)/1536))%1536;
   return [g<256||g>=1280?255:g>=512&&g<1024?0:g<512?511-g:g-1024,g>=1024?0:g>=256&&g<768?255:g<256?g:1023-g,g<512?0:g>=768&&g<1280?255:g<768?g-512:1535-g];};
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   if(inDigits(x,y))continue;
   let expected:number[];
   if(y>=line&&y<=line+lines)expected=gradient(x);
   else{
    const quad=Math.trunc(width*width/4)+Math.trunc(height*height/4)-radius*radius+x*x-x*width+y*y-y*height;
    const color=Math.trunc(8*x/width)^(quad<0?7:0);
    expected=[color&1?255:0,color&2?255:0,color&4?255:0];
   }
   expect(px(x,y),`${width}x${height} frame ${index} at ${x},${y}`).toEqual(expected);
  }
  // Decode each drawn digit from the centre pixel of each segment (a top, b top right, c bottom right, d bottom, e bottom left, f top left, g middle).
  const decoded=[...shown].map((_,k)=>{
   const left=dx0-8*seg*(shown.length-k),on=(cx:number,cy:number)=>px(left+Math.trunc(cx*seg+seg/2),dy0+Math.trunc(cy*seg+seg/2))[0]===255;
   const lit=[on(3,0),on(6,3),on(6,9),on(3,12),on(0,9),on(0,3),on(3,6)].map((value,i)=>value?'abcdefg'[i]:'').join('');
   return Number(Object.entries(segments).find(([,set])=>set.length===lit.length&&[...set].every(c=>lit.includes(c)))?.[0]);
  }).join('');
  expect(decoded,`${width}x${height} frame ${index}`).toBe(shown);
 }
});

it('draws rgbtestsrc and color like closed-form restatements and keeps nullsrc frames zero',()=>{
 for(const [width,height,complement]of [[320,240,false],[37,21,true],[1,6,true],[7,13,false]] as const){
  const source=parse('rgbtestsrc',`s=${width}x${height}:co=${complement?1:0}`);
  const bands=complement?[[1,0,0],[0,1,1],[0,1,0],[1,0,1],[0,0,1],[1,1,0]]:[[1,0,0],[0,1,0],[0,0,1]];
  const expected=(x:number,y:number)=>{const c=Math.floor(256*x/width),band=bands[Math.min(bands.length-1,Math.floor(bands.length*y/height))]!;return [band[0]!*c,band[1]!*c,band[2]!*c,c];};
  const rgba=frame(source,'rgba',0n),argb=frame(source,'argb',5n),bgr=frame(source,'bgr24',0n),gbrp=frame(source,'gbrp',0n),plane=width*height;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const [r,g,b,a]=expected(x,y),i=y*width+x;
   expect([...rgba.subarray(i*4,i*4+4)]).toEqual([r,g,b,a]);
   expect([...argb.subarray(i*4,i*4+4)]).toEqual([a,r,g,b]);
   expect([...bgr.subarray(i*3,i*3+3)]).toEqual([b,g,r]);
   expect([gbrp[i],gbrp[plane+i],gbrp[2*plane+i]]).toEqual([g,b,r]);
  }
 }
 // BT.601 MPEG-range values of the primaries (ff_draw_color), full-range gray, and RGB/alpha bytes as given.
 const color=(text:string,format:string)=>frame(parse('color',`c=${text}:s=3x3`),format,0n);
 expect([...color('black','yuv420p')]).toEqual([...new Array(9).fill(16),128,128,128,128,128,128,128,128]);
 expect([...color('white','yuv420p').subarray(0,9)]).toEqual(new Array(9).fill(235));
 expect([...color('red','yuv444p')].filter((_,i)=>i%9===0)).toEqual([81,90,240]);
 expect([...color('white','gray')]).toEqual(new Array(9).fill(255));
 expect([...color('0x10203040','rgba').subarray(0,4)]).toEqual([0x10,0x20,0x30,0x40]);
 expect([...color('0x10203040','bgra').subarray(0,4)]).toEqual([0x30,0x20,0x10,0x40]);
 expect([...color('blue@0.5','yuva420p').subarray(-9)]).toEqual(new Array(9).fill(127));
 const nulls=parse('nullsrc','s=5x3');
 for(const format of ['yuv420p','rgb24','gbrp','rgb565le'])expect(frame(nulls,format,3n).every(byte=>byte===0)).toBe(true);
});

it('claims -f lavfi and zero-input -filter_complex video source commands, and refuses before opening any output',async()=>{
 const command=(global:readonly [string,string|null][],inputs:readonly {url:string;options:readonly [string,string|null][]}[])=>({global:global.map(([name,value])=>({name,value})),inputs:inputs.map(input=>({url:input.url,options:input.options.map(([name,value])=>({name,value}))})),outputs:[{url:'/o',options:[]}]});
 expect(wantsVideoSourceGraph(command([],[{url:'testsrc',options:[['-f','lavfi']]}]))).toBe(true);
 expect(wantsVideoSourceGraph(command([],[{url:'smptebars=d=1',options:[['-f','lavfi']]}]))).toBe(true);
 expect(wantsVideoSourceGraph(command([],[{url:'sine=d=1',options:[['-f','lavfi']]}]))).toBe(false);
 expect(wantsVideoSourceGraph(command([['-filter_complex','color=c=red']],[]))).toBe(true);
 expect(wantsVideoSourceGraph(command([['-filter_complex','sine']],[]))).toBe(false);
 expect(wantsVideoSourceGraph(command([['-filter_complex','color']],[{url:'/in.raw',options:[['-f','rawvideo']]}]))).toBe(false);
 let opened=0;
 const filesystem:VirtualFileSystem={async openRead(){throw new Error('unused');},async openWrite(){opened++;return {async write(){},async commit(){},async abort(){}};}};
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:4,maxCpuTimeMs:10000}});
 for(const args of [['-f','lavfi','-i','testsrc','-f','rawvideo','/o'],['-f','lavfi','-i','testsrc2=d=1','-f','rawvideo','/o'],['-filter_complex','color=d=1','-f','wav','/o.wav'],['-f','lavfi','-i','color=d=1','-c:v','png','-f','rawvideo','/o'],['-f','lavfi','-i','color=c=foo','-f','rawvideo','/o']]){
  const result=await ffmpeg.exec(args);
  expect(result.exitCode,args.join(' ')).not.toBe(0);
 }
 expect(opened).toBe(0);
 // Cancellation before the output opens.
 const controller=new AbortController();controller.abort();
 const cancelled=await ffmpeg.exec(['-f','lavfi','-i','testsrc=d=1','-f','rawvideo','/o'],{signal:controller.signal});
 expect(cancelled.exitCode).not.toBe(0);expect(opened).toBe(0);
});
it('writes the #sar header through the rawvideo encoder SAR check and reports native binding errors with status 234',async()=>{
 // Independent restatement of av_image_check_sar as used by avcodec_open2: a SAR whose scaled width (num < den) or height
 // (num > den) truncates to zero is replaced by 0/1; 0/x and n/n pass unchanged.
 const naive=(width:number,height:number,num:number,den:number)=>{
  if(num===0||num===den)return `${num}/${den}`;
  const scaled=num<den?Math.floor(width*num/den):Math.floor(height*den/num);
  return scaled>0?`${num}/${den}`:'0/1';
 };
 const files=new Map<string,Uint8Array[]>();let opened=0;
 const filesystem:VirtualFileSystem={async openRead(){throw new Error('unused');},async openWrite(path){opened++;const chunks:Uint8Array[]=[];return {async write(data:Uint8Array){chunks.push(data.slice());},async commit(){files.set(path,chunks);},async abort(){}};}};
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const cases:readonly (readonly [string,number,number,number,number])[]=[['8x8',100,1,8,8],['8x8',9,1,8,8],['8x8',8,1,8,8],['8x8',1,9,8,8],['8x8',1,8,8,8],['8x8',1000,1001,8,8],['8x8',2147483647,1,8,8],['320x240',100,1,320,240],['3x5',6,1,3,5],['3x5',5,1,3,5],['3x5',1,3,3,5],['3x5',1,4,3,5],['8x8',0,1,8,8],['8x8',7,7,8,8]];
 for(const [size,num,den,width,height]of cases)for(const [path,graph]of [['-f','lavfi'],['-filter_complex','']] as const){
  const description=`nullsrc=s=${size}:sar=${num}/${den}:d=0.04`,name=`/sar-${files.size}.md5`;
  const args=path==='-f'?['-f','lavfi','-i',description,'-f','framemd5',name]:['-filter_complex',description+graph,'-f','framemd5',name];
  const result=await ffmpeg.exec(args);
  expect(result.exitCode,args.join(' ')).toBe(0);
  const text=new TextDecoder().decode(Buffer.concat(files.get(name)!));
  expect(/#sar 0: (\S+)/.exec(text)?.[1],args.join(' ')).toBe(naive(width,height,num,den));
 }
 const before=opened;
 for(const args of [['-f','lavfi','-i','color=s=8x8:d=0.08','-vn','-f','framemd5','/x'],['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0','-vn','-f','framemd5','/x'],['-f','lavfi','-i','color=s=8x8:d=0.08','-map','1','-f','framemd5','/x'],['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:a','-f','framemd5','/x'],
  ['-filter_complex','color=s=8x8:d=0.08[a]','-map','[a]','-map','[a]','-f','framecrc','/x'],['-filter_complex','color=s=8x8:d=0.08','-map','[a]','-f','framecrc','/x'],['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-map','[a]','-f','framecrc','/x'],['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-f','framecrc','/x'],['-filter_complex','color[a];testsrc[b]','-map','[a]','-f','framecrc','/x']]){
  const result=await ffmpeg.exec(args);
  expect(result.exitCode,`${args.join(' ')}: ${JSON.stringify(result.diagnostics)}`).toBe(234);
 }
 expect(opened).toBe(before);
 // Native-valid forms beyond one source stream stay refused with status 1.
 for(const args of [['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-map','[b]','-map','[a]','-f','framecrc','/x'],['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0','-map','0','-f','framecrc','/x'],['-filter_complex','color=d=0.08;testsrc=d=0.08','-f','framecrc','/x']]){
  const result=await ffmpeg.exec(args);
  expect(result.exitCode,args.join(' ')).toBe(1);
 }
 expect(opened).toBe(before);
});
