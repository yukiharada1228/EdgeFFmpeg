import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError,createFramerateConverter,framerateBlend,framerateClock,framerateSceneScore,parseFramerateOptions,videoOperator} from '@edge-ffmpeg/avfilter';
import type {FramerateSettings,VideoRateOutput} from '@edge-ffmpeg/avfilter';
import {framerateOperator,frameratePixelFormats} from '../../packages/avfilter/src/video-ops/framerate.js';
/** A frame with padded strides and a deterministic pattern; level shifts every sample (scene changes). */
const frame=(pixelFormat:string,width:number,height:number,seed:number,level=0):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%5),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=(level+(i*3+seed)%40+(state>>>30))&255;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:null,metadata:{seed:String(seed)}};
};
const tight=(f:VideoFrameData)=>{const layout=pixelLayout(f.pixelFormat,f.width,f.height);return layout.planes.map((plane,p)=>Array.from({length:plane.height},(_,y)=>[...f.planes[p]!.subarray(y*f.linesizes[p]!,y*f.linesizes[p]!+plane.rowBytes)]).flat());};
/** blend_frames8_c restated: (a * (128 - f) + b * f + 64) >> 7 on every byte of every plane. */
const naiveBlend=(a:VideoFrameData,b:VideoFrameData,factor:number)=>{const x=tight(a),y=tight(b);return x.map((plane,p)=>plane.map((v,i)=>Math.floor((v*(128-factor)+y[p]![i]!*factor+64)/128)));};
/** get_scene_score restated: SAD of plane 0 over width x height, mafd = sad * 100 / pixels / 256 in double, then the
 * smaller of mafd and |mafd - prev| rounded to float and clamped to [0, 100]. */
const naiveScore=(a:VideoFrameData,b:VideoFrameData,previous:number)=>{let sad=0;for(let y=0;y<a.height;y++)for(let x=0;x<a.width;x++)sad+=Math.abs(a.planes[0]![y*a.linesizes[0]!+x]!-b.planes[0]![y*b.linesizes[0]!+x]!);const mafd=sad*100/(a.width*a.height)/256;return {score:Math.min(100,Math.max(0,Math.fround(Math.min(mafd,Math.abs(mafd-previous))))),mafd};};
const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
/** av_rescale with round-half-away for non-negative operands. */
const rescale=(a:bigint,b:bigint,c:bigint)=>a<0n?-((-a*b+c/2n)/c):(a*b+c/2n)/c;
type Output={readonly pts:bigint;readonly kind:'clone'|'blend';readonly source:number;readonly factor?:number;readonly other?:number;readonly duration:bigint|null};
/**
 * The framerate algorithm restated from the filter's documentation and source: input pts rescaled into the output time base
 * (frames repeating the current pts dropped, a backward pts restarting the output clock), output n at start + n / fps,
 * emitted while below the newest input (below newest + delta at EOF); each output is the older or newer frame outside the
 * interp_start..interp_end window, else their blend at factor round(128 * position) unless scene detection reports a score
 * at or above the scene level for the pair, which picks the nearer frame. A lone frame at EOF is emitted once.
 */
function naive(settings:FramerateSettings,inputTb:{num:bigint;den:bigint},ptsList:readonly bigint[],videos:readonly VideoFrameData[]):Output[]{
 const g=gcd(inputTb.num*settings.fps.num,inputTb.den*settings.fps.den),num=g,den=inputTb.den*settings.fps.num,d=gcd(num,den),tb={num:num/d,den:den/d};
 const out:Output[]=[];let older:number|null=null,newer:number|null=null,p0=0n,p1=0n,start:bigint|null=null,n=0n,prev=0,score:number|null=null;
 const emit=(flush:boolean)=>{
  for(;;){
   if(newer===null||(older===null&&!flush))return;
   const work=start!+rescale(n,settings.fps.den*tb.den,tb.num*settings.fps.num);
   if(!flush&&work>=p1)return;
   if(older===null){out.push({pts:work,kind:'clone',source:newer,duration:null});newer=null;n++;continue;}
   const delta=p1-p0;if(flush&&work>=p1+delta)return;
   const i128=rescale(work-p0,128n,delta),i256=rescale(work-p0,256n,delta);
   if(i128>=128n||i256>BigInt(settings.interpEnd))out.push({pts:work,kind:'clone',source:newer,duration:null});
   else if(i128<=0n||i256<BigInt(settings.interpStart))out.push({pts:work,kind:'clone',source:older,duration:null});
   else{
    let s=0;if(settings.flags&1){if(score===null){const r=naiveScore(videos[older]!,videos[newer]!,prev);prev=r.mafd;score=r.score;}s=score;}
    if(s<settings.scene)out.push({pts:work,kind:'blend',source:older,other:newer,factor:Number(i128),duration:BigInt(older+1)});
    else out.push({pts:work,kind:'clone',source:i128>64n?newer:older,duration:null});
   }
   n++;
  }
 };
 for(const [k,pts]of ptsList.entries()){
  const p=rescale(pts*inputTb.num*tb.den,1n,inputTb.den*tb.num);
  if(newer!==null&&p===p1)continue;
  older=newer;p0=p1;newer=k;p1=p;score=null;
  if(p1-p0<0n){start=p1;n=0n;older=null;}
  start??=p1;emit(false);
 }
 emit(true);
 return out;
}
const fails=(run:()=>unknown,status:number,message:RegExp)=>{try{run();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(status);expect((error as Error).message).toMatch(message);return;}throw new Error('expected a failure');};
it('parses framerate options in shorthand order with video rates, flags, overrides and native statuses',()=>{
 expect(parseFramerateOptions(null).settings).toEqual({fps:{num:50n,den:1n},interpStart:15,interpEnd:240,scene:8.2,flags:1});
 expect(parseFramerateOptions('ntsc:0:255:0:0').settings).toEqual({fps:{num:30000n,den:1001n},interpStart:0,interpEnd:255,scene:0,flags:0});
 expect(parseFramerateOptions('fps=29.97:flags=-scd+4:scene=max').settings).toMatchObject({fps:{num:2997n,den:100n},flags:4,scene:100});
 expect(parseFramerateOptions('flags=scd-scd+scene_change_detect:interp_start=2.5').settings).toMatchObject({flags:1,interpStart:2});
 fails(()=>parseFramerateOptions('fps=0'),234,/Unable to parse "fps" option value "0" as video rate/);fails(()=>parseFramerateOptions('scene=101'),222,/'scene' to filter 'framerate': Result too large/);
 fails(()=>parseFramerateOptions('flags=3.5'),222,/'flags'.*Result too large/);fails(()=>parseFramerateOptions('interp_end=256'),222,/Result too large/);
 fails(()=>parseFramerateOptions('enable=1'),176,/Timeline \('enable' option\) not supported with filter 'framerate'/);fails(()=>parseFramerateOptions('bar=1'),8,/Option not found/);
 fails(()=>parseFramerateOptions('threads=1'),1,/generic option threads/);fails(()=>parseFramerateOptions('1:2:3:4:5:6'),234,/No option name near '6'/);
});
it('reduces the output time base like config_output and blends and scores like the restatements',()=>{
 for(const [tb,fps]of [[[1n,25n],[60n,1n]],[[1001n,30000n],[24n,1n]],[[1n,90000n],[30000n,1001n]],[[3n,7n],[2997n,100n]],[[1n,1000000n],[1000n,1n]]] as const){
  const g=gcd(tb[0]*fps[0],tb[1]*fps[1]),num=g,den=tb[1]*fps[0],d=gcd(num,den);
  expect(framerateClock({num:fps[0],den:fps[1]},{timeBase:{num:tb[0],den:tb[1]},frameRate:{num:0n,den:1n}})).toEqual({timeBase:{num:num/d,den:den/d},frameRate:{num:fps[0],den:fps[1]},exact:true});
 }
 expect(framerateClock({num:2147483647n,den:1n},{timeBase:{num:1n,den:2147483646n},frameRate:{num:0n,den:1n}}).exact).toBe(false);
 for(const format of ['yuv420p','yuv422p','yuv444p'])for(const factor of [1,13,64,100,127]){
  const a=frame(format,9,6,1),b=frame(format,9,6,2,90),out=framerateBlend(a,b,factor,{maxFrameBytes:1<<20});
  expect(tight(out),`${format} ${factor}`).toEqual(naiveBlend(a,b,factor));expect(out.metadata).toEqual({seed:'1'});
  for(const previous of [0,3.5,40])expect(framerateSceneScore(a,b,previous)).toEqual(naiveScore(a,b,previous));
 }
 expect(framerateSceneScore(frame('yuv420p',4,4,1),frame('yuv420p',6,4,2),2.5)).toEqual({score:0,mafd:2.5});
 expect(()=>framerateBlend(frame('yuv420p',4,5,1),frame('yuv420p',4,5,2),3,{maxFrameBytes:1<<20})).toThrow(/odd height/);
 expect(()=>framerateBlend(frame('gray',4,4,1),frame('gray',4,4,2),3,{maxFrameBytes:1<<20})).toThrow(/gray is not implemented/);
 expect(()=>framerateBlend(frame('yuv444p',4,4,1),frame('yuv444p',4,4,2),128,{maxFrameBytes:1<<20})).toThrow(/blend factor/);
});
type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint};
it('emits the outputs of the restated algorithm for up and down conversion, repeated and backward timestamps and scene changes',()=>{
 const levels=[0,2,4,120,122,124,126,0,3];
 const cases:readonly [string,readonly bigint[],readonly [bigint,bigint]][]=[
  ['fps=60',[0n,1n,2n,3n,4n,5n,6n,7n,8n],[1n,25n]],['fps=24:scene=0',[0n,1n,2n,3n,4n,5n,6n,7n,8n],[1n,25n]],['fps=10',[0n,1n,2n,3n,4n,5n,6n,7n,8n],[1n,25n]],
  ['fps=100:interp_start=0:interp_end=255:flags=0',[0n,1n,2n,3n,4n],[1n,25n]],['fps=50:interp_start=64:interp_end=192:scene=30',[0n,1n,2n,3n,4n,5n,6n,7n,8n],[1n,25n]],
  ['fps=40',[0n,0n,1n,1n,2n,3n,3n,4n,5n],[1n,10n]],['fps=60',[0n,4n,8n,2n,6n,10n,1n,5n,9n],[1n,25n]],['fps=30000/1001',[0n,1001n,2002n,3003n,4004n],[1n,24000n]],
  ['fps=25',[7n],[1n,25n]],['fps=7/3:scene=2',[0n,3n,5n,6n,10n,11n,14n,15n,20n],[1n,25n]],['fps=60:scene=100',[0n,1n,2n,3n,4n,5n,6n,7n,8n],[1n,25n]]
 ];
 for(const [options,ptsList,tb]of cases){
  const settings=parseFramerateOptions(options).settings,videos=ptsList.map((_,k)=>frame('yuv420p',6,4,k+1,levels[k]!)),frames=videos.map((video,k)=>({id:k,video,duration:BigInt(k+1)}));
  const released:number[]=[],clock={timeBase:{num:tb[0],den:tb[1]},frameRate:{num:0n,den:1n}};
  const converter=createFramerateConverter<Frame>(settings,clock,{video:f=>f.video,duration:f=>f.duration,bytes:f=>f.video.planes[0]!.length,release:f=>{released.push(f.id);},maxFrameBytes:1<<20,geometry:{format:'yuv420p',width:6,height:4}});
  const outputs:VideoRateOutput<Frame>[]=[];
  for(const [k,f]of frames.entries()){outputs.push(...converter.push(f,ptsList[k]!));expect(converter.retainedFrames,options).toBeLessThanOrEqual(3);}
  const end=converter.end(99n);outputs.push(...end.frames);expect(end.statusPts,options).toBe(99n);
  const expected=naive(settings,{num:tb[0],den:tb[1]},ptsList,videos);
  expect(outputs.length,options).toBe(expected.length);
  for(const [k,output]of outputs.entries()){
   const want=expected[k]!;expect(output.pts,`${options} ${k}`).toBe(want.pts);expect(output.duration,`${options} ${k}`).toBe(want.duration);
   if(want.kind==='clone')expect(output.frame,`${options} ${k}`).toBe(frames[want.source]);
   else expect(tight(output.generated!),`${options} ${k}`).toEqual(naiveBlend(videos[want.source]!,videos[want.other!]!,want.factor!));
  }
  converter.dispose();expect([...new Set(released)].sort((a,b)=>a-b),options).toEqual(frames.map(f=>f.id));expect(released.length,options).toBe(frames.length);
 }
 expect(()=>createFramerateConverter<Frame>(parseFramerateOptions(null).settings,{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{video:f=>f.video,duration:f=>f.duration,maxFrameBytes:1<<20,geometry:{format:'yuv420p',width:4,height:5}})).toThrow(/odd height/);
 expect(()=>createFramerateConverter<Frame>(parseFramerateOptions(null).settings,{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{duration:f=>f.duration})).toThrow(/pixel data/);
});
it('declares framerate as a chain-only rate operator with the native format list and the reduced output clock',()=>{
 expect(videoOperator('framerate')).toBe(framerateOperator);
 expect(framerateOperator).toMatchObject({role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true});
 expect(frameratePixelFormats.slice(0,5)).toEqual(['yuv410p','yuv411p','yuvj411p','yuv420p','yuvj420p']);expect(frameratePixelFormats).toHaveLength(20);
 expect(framerateOperator.rateClock!(parseFramerateOptions('fps=60'),{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},'Parsed_framerate_0')).toEqual({timeBase:{num:1n,den:300n},frameRate:{num:60n,den:1n}});
 expect(framerateOperator.geometry!(parseFramerateOptions(null),[{format:'yuvj422p',width:5,height:3}])).toEqual({width:5,height:3});
 expect(()=>framerateOperator.geometry!(parseFramerateOptions(null),[{format:'yuv420p',width:5,height:3}])).toThrow(VideoFilterParseError);
 expect(()=>framerateOperator.geometry!(parseFramerateOptions(null),[{format:'yuv410p',width:8,height:8}])).toThrow(/yuv410p is not implemented/);
});
