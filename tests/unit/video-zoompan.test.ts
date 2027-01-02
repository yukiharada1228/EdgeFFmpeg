import {describe,expect,it} from 'vitest';
import {createZoompanConverter,parseZoompanOptions,zoompanClock,zoompanClip,zoompanFrameCount,zoompanExpressionFailure,zoompanPixelFormats,zoompanScalarBytes,videoOperator,chainOnlyVideoOperator,supportsVideoPath,planTimedVideoGraph,compileVideoFilterChain,VideoFilterParseError,VideoFilterError} from '@edge-ffmpeg/avfilter';
import type {ZoompanSettings,ZoompanOutput} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
const tb25={num:1n,den:25n},fr25={num:25n,den:1n};
const failure=(args:string)=>{try{parseZoompanOptions(args);}catch(error){if(error instanceof VideoFilterParseError)return {message:error.message,exitCode:error.exitCode,diagnostic:error.diagnostic};throw error;}throw new Error('parsed '+args);};
/** A deterministic frame in a tight layout. */
function frame(format:string,width:number,height:number,salt:number):VideoFrameData{
 const layout=pixelLayout(format,width,height),data=new Uint8Array(layout.bytes);for(let i=0;i<data.length;i++)data[i]=(i*29+salt*71+(i>>4)*7)&255;
 return {width,height,pixelFormat:format,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:null,metadata:{}};
}
type Held={readonly data:VideoFrameData;released:number};
const converterFor=(args:string,format:string,extra:{maxStateBytes?:number;sampleAspectRatio?:{num:bigint;den:bigint}}={})=>createZoompanConverter<Held>(parseZoompanOptions(args),{timeBase:tb25,frameRate:fr25},{frameData:held=>held.data,release:held=>{held.released++;},bytes:held=>held.data.planes.reduce((sum,plane)=>sum+plane.byteLength,0),geometry:{format,width:parseZoompanOptions(args).width||16,height:parseZoompanOptions(args).height||12,...(extra.sampleAspectRatio?{sampleAspectRatio:extra.sampleAspectRatio}:{})},maxFrameBytes:1<<20,numericProfile:'darwin-arm64',arithmetic:'scalar',...(extra.maxStateBytes===undefined?{}:{maxStateBytes:extra.maxStateBytes})});
describe('zoompan options',()=>{
 const defaults:ZoompanSettings={zoom:'1',x:'0',y:'0',duration:'90',width:1280,height:720,frameRate:fr25};
 it('parses zoompan_options with the Native defaults, shorthand order, aliases and overrides',()=>{
  expect(parseZoompanOptions(null)).toEqual(defaults);expect(parseZoompanOptions('')).toEqual(defaults);
  expect(parseZoompanOptions('1.4:2:1:5:11x7:15')).toEqual({zoom:'1.4',x:'2',y:'1',duration:'5',width:11,height:7,frameRate:{num:15n,den:1n}});
  expect(parseZoompanOptions('zoom=2:z=1.2:zoom=1.3')).toEqual({...defaults,zoom:'1.3'});
  expect(parseZoompanOptions(' z = min(zoom+0.0015\\,1.5) : d = 125 : s = qcif : fps = ntsc ')).toEqual({...defaults,zoom:'min(zoom+0.0015,1.5)',duration:'125',width:176,height:144,frameRate:{num:30000n,den:1001n}});
  expect(parseZoompanOptions('s=none:fps=30000/1001')).toEqual({...defaults,width:0,height:0,frameRate:{num:30000n,den:1001n}});
  expect(parseZoompanOptions('x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2)')).toEqual({...defaults,x:'iw/2-(iw/zoom/2)',y:'ih/2-(ih/zoom/2)'});
 });
 it('keeps the Native statuses and messages and refuses what is not implemented',()=>{
  expect(failure('foo=1')).toEqual({message:"Error applying option 'foo' to filter 'zoompan': Option not found",exitCode:8,diagnostic:'invalid-arguments'});
  for(const [args,name] of [['s=abc','s'],['s=0x5','s'],['fps=0','fps'],['fps=-1','fps'],['fps=abc','fps']] as const)expect(failure(args)).toEqual({message:`Error applying option '${name}' to filter 'zoompan': Invalid argument`,exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('1:2:3:4:5x5:6:7')).toEqual({message:"No option name near '7'",exitCode:234,diagnostic:'invalid-arguments'});
  expect(failure('d=1:enable=1')).toEqual({message:"Timeline ('enable' option) not supported with filter 'zoompan'",exitCode:176,diagnostic:'invalid-arguments'});
  for(const args of ['threads=2','/zoom=file','x=1+','z=min(1\\,2'])expect(failure(args).diagnostic,args).toBe('unsupported-filter');
 });
 it('classifies expression parse errors with the eval.c messages, zoom first, then x and y, d separately',()=>{
  expect(zoompanExpressionFailure('zoom','foo')).toBe("Undefined constant or missing '(' in 'foo'");
  expect(zoompanExpressionFailure('x','bar(1)')).toBe("Unknown function in 'bar(1)'");
  expect(zoompanExpressionFailure('y',' ')).toBe("Undefined constant or missing '(' in ''");
  expect(zoompanExpressionFailure('zoom','in_w*zoom+pzoom-on+in+duration+pduration+in_time+it+out_time+time+ot+frame+px+py+a+sar+dar+hsub+vsub+iw+ih+ow+oh+out_w+out_h+in_h')).toBeNull();
  const settings=parseZoompanOptions('z=foo:x=bar:d=baz');
  expect(settings.failure).toBe("Undefined constant or missing '(' in 'foo'");expect(settings.durationFailure).toBe("Undefined constant or missing '(' in 'baz'");
  expect(()=>zoompanClock(settings)).toThrow("Undefined constant or missing '(' in 'foo'");
  expect(parseZoompanOptions('x=bar').failure).toBe("Undefined constant or missing '(' in 'bar'");
  expect(zoompanClock(parseZoompanOptions('fps=30000/1001'))).toEqual({timeBase:{num:1001n,den:30000n},frameRate:{num:30000n,den:1001n}});
 });
});
describe('zoompan arithmetic',()=>{
 it('clips like FFMIN(FFMAX(a, amin), amax): NaN becomes the minimum',()=>{
  expect(zoompanClip(Number.NaN,1,10)).toBe(1);expect(zoompanClip(Number.NaN,0,5)).toBe(0);
  expect(zoompanClip(-Infinity,1,10)).toBe(1);expect(zoompanClip(Infinity,1,10)).toBe(10);expect(zoompanClip(3.5,1,10)).toBe(3.5);
  expect(Object.is(zoompanClip(-0,0,4),0)).toBe(true);
 });
 it('converts d to int with fcvtzs saturation on darwin-arm64 and cvttsd2si INT_MIN on linux-x64',()=>{
  expect(zoompanFrameCount(3.9,'darwin-arm64')).toBe(3);expect(zoompanFrameCount(-3.9,'linux-x64')).toBe(-3);
  expect(zoompanFrameCount(1e12,'darwin-arm64')).toBe(2147483647);expect(zoompanFrameCount(-1e12,'darwin-arm64')).toBe(-2147483648);expect(zoompanFrameCount(Infinity,'darwin-arm64')).toBe(2147483647);
  expect(zoompanFrameCount(1e12,'linux-x64')).toBe(-2147483648);expect(zoompanFrameCount(2147483647.5,'linux-x64')).toBe(2147483647);expect(zoompanFrameCount(2147483648,'linux-x64')).toBe(-2147483648);
 });
});
/**
 * An independent restatement of output_single_frame for z='min(zoom+0.1,1.5)', centred x and y and d=3, written
 * directly in JavaScript without the expression evaluator: each output is SWS_BICUBIC of the chroma-aligned crop,
 * here copied into its own tight frame before scaling.
 */
function naive(format:string,inputs:readonly VideoFrameData[],outW:number,outH:number){
 const shifts:Record<string,readonly [number,number]>={yuv420p:[1,1],yuv422p:[1,0],yuv444p:[0,0],yuva420p:[1,1],gray:[0,0],gbrp:[0,0]},[sw,sh]=shifts[format]!;
 const clip=(value:number,low:number,high:number)=>Math.min(Math.max(value,low),high);
 const out:{pts:bigint;data:VideoFrameData}[]=[];let count=0n;
 for(const input of inputs){
  let zoom=1;
  for(let i=0;i<3;i++){
   zoom=clip(Math.min(zoom+0.1,1.5),1,10);
   const w=Math.trunc(input.width*(1/zoom)),h=Math.trunc(input.height*(1/zoom));
   const dx=clip(input.width/2-input.width/zoom/2,0,Math.max(input.width-w,0)),dy=clip(input.height/2-input.height/zoom/2,0,Math.max(input.height-h,0));
   const left=Math.trunc(dx)>>sw<<sw,top=Math.trunc(dy)>>sh<<sh;
   const crop=pixelLayout(format,w,h),bytes=new Uint8Array(crop.bytes);
   crop.planes.forEach((plane,k)=>{const chroma=k===1||k===2,px=chroma?Math.ceil(left/(1<<sw)):left,py=chroma?Math.ceil(top/(1<<sh)):top;for(let row=0;row<plane.height;row++)for(let col=0;col<plane.rowBytes;col++)bytes[plane.offset+row*plane.rowBytes+col]=input.planes[k]![(py+row)*input.linesizes[k]!+px+col]!;});
   const tight:VideoFrameData={width:w,height:h,pixelFormat:format,planes:crop.planes.map(p=>bytes.subarray(p.offset,p.offset+p.bytes)),linesizes:crop.planes.map(p=>p.rowBytes),pts:null,metadata:{}};
   out.push({pts:count++,data:resizeVideoFrame(tight,outW,outH,{maxFrameBytes:1<<20,arithmetic:'scalar',outputPixelFormat:format})});
  }
 }
 return out;
}
describe('zoompan converter',()=>{
 it('matches the independent restatement in every executable format, even and odd sizes',()=>{
  for(const format of ['yuv420p','yuv422p','yuv444p','yuva420p','gray','gbrp'])for(const [width,height,outW,outH]of [[16,12,9,7],[15,9,20,11],[40,30,13,5]] as const){
   const inputs=[frame(format,width,height,1),frame(format,width,height,2)],converter=createZoompanConverter<VideoFrameData>(parseZoompanOptions(`z=min(zoom+0.1\\,1.5):x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=3:s=${outW}x${outH}`),{timeBase:tb25,frameRate:fr25},{frameData:value=>value,geometry:{format,width:outW,height:outH},maxFrameBytes:1<<20,numericProfile:'darwin-arm64',arithmetic:'scalar'});
   const actual:ZoompanOutput[]=[];for(const [index,input]of inputs.entries())actual.push(...converter.push(input,BigInt(index)));
   const expected=naive(format,inputs,outW,outH),label=`${format} ${width}x${height}->${outW}x${outH}`;
   expect(actual.map(output=>output.pts),label).toEqual(expected.map(output=>output.pts));
   for(const [index,output]of actual.entries()){expect(output.duration).toBe(0n);expect(output.generated.planes.map(plane=>[...plane]),`${label} #${index}`).toEqual(expected[index]!.data.planes.map(plane=>[...plane]));}
   expect(converter.end(7n)).toMatchObject({statusPts:7n});
  }
 });
 it('gives nb_frames outputs per input, at least one, with the per-input and carried variables',()=>{
  const trace=(args:string,count:number,sar?:{num:bigint;den:bigint})=>{const converter=converterFor(args,'gray',sar?{sampleAspectRatio:sar}:{}),held:Held[]=[],out:string[]=[];for(let i=0;i<count;i++){const value={data:frame('gray',16,12,i),released:0};held.push(value);for(const output of converter.push(value,BigInt(i)))out.push(`${output.pts}:${output.generated.width}x${output.generated.height}`);}return {out,released:held.map(value=>value.released),converter};};
  expect(trace('d=0:s=4x2',2).out).toEqual(['0:4x2','1:4x2']);expect(trace('d=-5:s=4x2',1).out).toEqual(['0:4x2']);
  expect(trace('d=in+1:s=4x2',3).out).toHaveLength(6);expect(trace('d=2.9:s=4x2',2).out).toHaveLength(4);
  const carried=trace('d=2:s=none',2);expect(carried.out).toEqual(['0:16x12','1:16x12','2:16x12','3:16x12']);expect(carried.released).toEqual([1,1]);
  expect(carried.converter.statistics).toEqual({framesIn:2,framesOut:4});expect(carried.converter.retainedFrames).toBe(0);
  // d reads out_w 0 after s=none, the input sar and pduration of the previous input.
  expect(trace('d=ow+1:s=none',1).out).toHaveLength(1);expect(trace('d=sar*2:s=4x2',1,{num:3n,den:2n}).out).toHaveLength(3);expect(trace('d=if(pduration\\,1\\,2):s=4x2',2).out).toHaveLength(3);
 });
 it('runs Native activate calls: held frames only while wanted, the next input regardless, then the status',()=>{
  const converter=converterFor('d=2:s=4x2','gray'),queue=[{data:frame('gray',16,12,1),released:0},{data:frame('gray',16,12,2),released:0}],EOF=-541478725;
  let status:{status:number;pts:bigint|null}|null=null;
  const port={consume:()=>{const next=queue.shift();return next?{frame:next,pts:0n}:null;},acknowledge:()=>queue.length?null:status};
  const kinds:string[]=[];const step=(wanted:boolean)=>{const result=converter.activate(port,wanted);kinds.push(result.kind==='frame'?`frame${result.output.pts}`:result.kind);return result;};
  step(false);step(false);step(true);step(false);step(true);step(true);status={status:EOF,pts:9n};step(false);
  expect(kinds).toEqual(['frame0','not-ready','frame1','frame2','frame3','request','status']);
  expect(converter.retainedFrames).toBe(0);
  const idle=converterFor('d=2:s=4x2','gray');expect(idle.activate({consume:()=>null,acknowledge:()=>null},true).kind).toBe('request');expect(idle.activate({consume:()=>null,acknowledge:()=>null},false).kind).toBe('not-ready');
 });
 it('fails d at the frame with the Native EINVAL and releases the frame',()=>{
  const nan=converterFor('d=0/0:s=4x2','gray'),value={data:frame('gray',16,12,1),released:0};
  expect(()=>nan.push(value,0n)).toThrow('Error while filtering: Invalid argument');expect(value.released).toBe(1);
  const parse=converterFor('d=bad:s=4x2','gray'),other={data:frame('gray',16,12,1),released:0};
  try{parse.push(other,0n);throw new Error('pushed');}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(234);expect((error as Error).message).toBe("Undefined constant or missing '(' in 'bad'");}
  expect(other.released).toBe(1);
 });
 it('bounds state, checks frames and releases held frames on dispose',()=>{
  const value={data:frame('gray',16,12,1),released:0};
  expect(()=>converterFor('d=2:s=4x2','gray',{maxStateBytes:zoompanScalarBytes+10}).push(value,0n)).toThrow('zoompan converter state budget exceeded');expect(value.released).toBe(1);
  const mismatch={data:frame('yuv420p',16,12,1),released:0};expect(()=>converterFor('d=1:s=4x2','gray').push(mismatch,0n)).toThrow('zoompan frame format differs from the negotiated format');expect(mismatch.released).toBe(1);
  const converter=converterFor('d=3:s=4x2','gray'),held={data:frame('gray',16,12,1),released:0},iterator=converter.push(held,0n)[Symbol.iterator]();iterator.next();
  expect(converter.retainedFrames).toBe(1);converter.dispose();expect(held.released).toBe(1);converter.dispose();expect(held.released).toBe(1);
  expect(()=>createZoompanConverter(parseZoompanOptions('d=1'),{timeBase:tb25,frameRate:fr25},{frameData:(value:VideoFrameData)=>value,geometry:{format:'gbrap',width:4,height:4},maxFrameBytes:1<<20,numericProfile:'darwin-arm64'})).toThrow('zoompan converter needs an executable negotiated format');
  const tiny=converterFor('z=10:d=1:s=4x2','gray');expect(()=>[...tiny.push({data:frame('gray',8,6,1),released:0},0n)]).toThrow('zoompan source region 0x0 (zoom 10 of a 8x6 frame) is not implemented');
 });
});
describe('zoompan registration and planning',()=>{
 const source=(format:string,width=16,height=12)=>({geometry:{format,width,height},timeBase:tb25,frameRate:fr25});
 it('registers zoompan as a chain-only rate operator on the actor and timed paths with its own output size',()=>{
  const op=videoOperator('zoompan')!;expect(op.role).toBe('rate');expect(op.chainOnly).toBe(true);expect(op.refusesCommands).toBe(true);expect(chainOnlyVideoOperator('zoompan')).toBe(true);
  for(const path of ['linear','graph','stream'] as const)expect(supportsVideoPath('zoompan',path)).toBe(false);
  for(const path of ['actor','timed'] as const)expect(supportsVideoPath('zoompan',path)).toBe(true);
  expect(()=>compileVideoFilterChain('zoompan=d=1')).toThrow(VideoFilterError);
  expect(op.formats!(undefined as never)).toEqual(zoompanPixelFormats);
 });
 it('plans the 1/fps clock, the s size (the input size after s=none) and the negotiated format',()=>{
  expect(planTimedVideoGraph('zoompan=d=2:s=9x7:fps=10',[source('yuv420p')],[null]).sinks[0]).toMatchObject({format:'yuv420p',width:9,height:7,timeBase:{num:1n,den:10n},frameRate:{num:10n,den:1n}});
  expect(planTimedVideoGraph('zoompan=d=2:s=none',[source('rgb24',15,9)],[null]).sinks[0]).toMatchObject({format:'gbrp',width:15,height:9,timeBase:tb25});
  expect(planTimedVideoGraph('zoompan=s=4x4',[source('nv12')],[null]).sinks[0]).toMatchObject({format:'yuv420p',width:4,height:4});
  expect(()=>planTimedVideoGraph('zoompan=s=4x4',[source('rgba')],[null])).toThrow('zoompan in pixel format gbrap is not implemented');
  expect(()=>planTimedVideoGraph('zoompan=z=foo:s=4x4',[source('gray')],[null])).toThrow("Undefined constant or missing '(' in 'foo'");
 });
});
