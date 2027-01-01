import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {VideoFilterParseError,createTmixConverter,parseTmixOptions,scanTmixWeight,tmixLrintf,tmixSettings,tmixSums,tmixVideoFrame,videoOperator} from '@edge-ffmpeg/avfilter';
import type {TmixSettings,VideoRateOutput} from '@edge-ffmpeg/avfilter';
import {tmixOperator,tmixPixelFormats} from '../../packages/avfilter/src/video-ops/tmix.js';
const F=Math.fround;
/** A frame with padded strides and a deterministic pattern that includes 0, 128 and 255. */
const frame=(pixelFormat:string,width:number,height:number,seed:number,pts=7n):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%5),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%7===0?0:i%7===3?255:i%7===5?128:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{}};
};
const tight=(f:VideoFrameData)=>{const layout=pixelLayout(f.pixelFormat,f.width,f.height);return layout.planes.map((plane,p)=>Array.from({length:plane.height},(_,y)=>[...f.planes[p]!.subarray(y*f.linesizes[p]!,y*f.linesizes[p]!+plane.rowBytes)]).flat());};
/**
 * Independent restatement of one mix_frames sample from the C source. Fast path (tmix, equal weights): the running uint16 sum
 * always equals the sum of the window (the replicated first frame included) modulo 65536, so the output is
 * ((window sum mod 65536) + n / 2) / n truncated to a byte. Weighted path: val accumulates src * weight with one rounding
 * per step (fmadd), is multiplied by wfactor in float, rounded half to even, converted to int64 with saturation, narrowed
 * to int and clipped to 0..255 (av_clip_uint8).
 */
function naiveSample(values:readonly number[],settings:TmixSettings):number{
 const n=values.length;
 if(settings.fast)return Math.trunc(((values.reduce((a,b)=>a+b,0)%65536)+(n>>1))/n)%256;
 let val=0;for(let i=0;i<n;i++)val=F(fusedMultiplyAdd(values[i]!,settings.weights[i]!,val,24));
 const x=F(val*settings.wfactor);let r:bigint;
 if(Number.isNaN(x))r=0n;else if(x>=2**63)r=(1n<<63n)-1n;else if(x< -(2**63))r=-(1n<<63n);else{const fl=Math.floor(x),d=x-fl;r=BigInt(d>0.5||(d===0.5&&fl%2!==0)?fl+1:fl);}
 const narrowed=Number(BigInt.asIntN(32,r));return narrowed<0?0:narrowed>255?255:narrowed;
}
function naiveFrame(window:readonly VideoFrameData[],settings:TmixSettings):number[][]{
 const planes=window.map(tight);
 return planes[0]!.map((plane,p)=>plane.map((value,i)=>(1<<p&settings.planes)?naiveSample(planes.map(frames=>frames[p]![i]!),settings):value));
}
const fails=(run:()=>unknown,status:number,message:RegExp)=>{try{run();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode).toBe(status);expect((error as Error).message).toMatch(message);return;}throw new Error('expected a failure');};
it('parses tmix options in shorthand order with weights, scale, planes, overrides and native statuses',()=>{
 expect(parseTmixOptions(null).settings).toEqual({frames:3,weights:[1,1,1],wfactor:F(1/3),fast:true,planes:15});
 expect(parseTmixOptions('4:1 2:0.5:5').settings).toEqual({frames:4,weights:[1,2,2,2],wfactor:0.5,fast:false,planes:5});
 expect(parseTmixOptions('frames=2:weights=3|3:scale=0.16666667').settings.fast).toBe(true);
 expect(parseTmixOptions('frames=3:weights=1 1 1:scale=0.333333343').settings.fast).toBe(true);
 expect(parseTmixOptions('frames=3:weights=1 1 1:scale=0.3333333').settings.fast).toBe(false);
 expect(parseTmixOptions('frames=3:weights=').settings).toEqual({frames:3,weights:[0,0,0],wfactor:Infinity,fast:true,planes:15});
 expect(parseTmixOptions('frames=2:weights=1 -1').settings).toMatchObject({weights:[1,-1],wfactor:Infinity,fast:false});
 expect(parseTmixOptions('planes=+16-1:frames=3:frames=2').settings).toMatchObject({frames:2,planes:30});
 expect(parseTmixOptions('frames=2:weights=1 2 x').settings.weights).toEqual([1,2]);
 expect([scanTmixWeight('1.5x'),scanTmixWeight('.5'),scanTmixWeight('-2e1'),scanTmixWeight('1e5e'),scanTmixWeight('0.1'),scanTmixWeight('x'),scanTmixWeight('1e'),scanTmixWeight('1e+')]).toEqual([1.5,0.5,-20,100000,F(0.1),null,null,null]);
 fails(()=>parseTmixOptions('weights=1 x'),234,/^Invalid syntax for weights\[1\]\.$/);fails(()=>parseTmixOptions('frames=0'),222,/'frames' to filter 'tmix': Result too large/);
 fails(()=>parseTmixOptions('scale=-1'),222,/Result too large/);fails(()=>parseTmixOptions('planes=3.5'),222,/'planes'.*Result too large/);
 fails(()=>parseTmixOptions('foo=1'),8,/Option not found/);fails(()=>parseTmixOptions('1:2:3:4:5'),234,/No option name near '5'/);
 fails(()=>parseTmixOptions('enable=1'),1,/tmix timeline \(enable\) is not implemented/);fails(()=>parseTmixOptions('weights=0x10'),1,/hexadecimal/);
 fails(()=>parseTmixOptions('weights=1e40'),1,/beyond 1e30/);fails(()=>parseTmixOptions('threads=1'),1,/generic option threads/);
});
it('mixes every eight-bit layout like the independent restatement on the fast and weighted paths',()=>{
 for(const format of ['yuv420p','gray','nv12','rgb24','bgra','yuva420p','gbrp','rgb8'])for(const options of ['frames=3:weights=1 2 1','frames=4','frames=300','frames=3:weights=0.3 -0.7 1.9:scale=3:planes=5','frames=2:weights=1 -1','frames=3:weights=']){
  const settings=parseTmixOptions(options).settings,frames=Array.from({length:6},(_,k)=>frame(format,7,5,k+3));
  const sums=tmixSums(format,7,5),window:VideoFrameData[]=[];let unique=0;
  for(const f of frames){
   if(window.length<settings.frames){window.push(f);unique++;while(window.length<settings.frames)window.push(f);}else{unique=Math.min(unique+1,settings.frames);window.shift();window.push(f);}
   expect(tight(tmixVideoFrame(window,settings,sums,unique,{maxFrameBytes:1<<20})),`${format} ${options}`).toEqual(naiveFrame(window,settings));
  }
 }
 expect([tmixLrintf(2.5),tmixLrintf(3.5),tmixLrintf(-2.5),tmixLrintf(NaN),tmixLrintf(Infinity),tmixLrintf(-Infinity),tmixLrintf(2**40+1),tmixLrintf(2**31)]).toEqual([2,4,-2,0,-1,0,1,-2147483648]);
 expect(tmixSettings(3,[],0,15)).toEqual({frames:3,weights:[0,0,0],wfactor:Infinity,fast:true,planes:15});
 expect(()=>tmixVideoFrame([frame('gray',4,4,1)],tmixSettings(2,[1],0,15),tmixSums('gray',4,4),1,{maxFrameBytes:1<<20})).toThrow(/one frame per mixed position/);
 expect(()=>tmixVideoFrame([frame('gray',4,4,1),frame('gray',4,3,1)],tmixSettings(2,[1],0,15),tmixSums('gray',4,4),1,{maxFrameBytes:1<<20})).toThrow(/differ in format or size/);
 expect(()=>tmixVideoFrame([frame('gray',4,4,1),frame('gray',4,4,1)],tmixSettings(2,[1],0,15),tmixSums('gray',4,4),1,{maxFrameBytes:8})).toThrow(/allocation limit/);
});
type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint};
it('emits one mixed frame per input frame with its pts and no duration, passes frames through at frames=1, then the input status',()=>{
 const settings=parseTmixOptions('frames=3:weights=1 2 1').settings,released:number[]=[];
 const converter=createTmixConverter<Frame>(settings,{video:f=>f.video,duration:f=>f.duration,bytes:f=>f.video.planes[0]!.length,release:f=>{released.push(f.id);},maxFrameBytes:1<<20,geometry:{format:'gray',width:9,height:3}});
 const frames=[0,1,2,3,4].map(k=>({id:k,video:frame('gray',9,3,k+9,BigInt(3*k)),duration:BigInt(1+k)})),outputs:VideoRateOutput<Frame>[]=[];
 for(const [k,f]of frames.entries()){outputs.push(...converter.push(f,BigInt(3*k)));expect(converter.retainedFrames).toBe(Math.min(k+1,3));}
 const end=converter.end(15n);outputs.push(...end.frames);expect(end.statusPts).toBe(15n);
 expect(outputs.map(output=>[output.pts,output.duration])).toEqual([[0n,0n],[3n,0n],[6n,0n],[9n,0n],[12n,0n]]);
 const windows=[[0,0,0],[0,0,1],[0,1,2],[1,2,3],[2,3,4]];
 for(const [k,output]of outputs.entries())expect(tight(output.generated!)).toEqual(naiveFrame(windows[k]!.map(i=>frames[i]!.video),settings));
 expect(released).toEqual([0,1]);converter.dispose();expect(released.sort()).toEqual([0,1,2,3,4]);
 const single=createTmixConverter<Frame>(parseTmixOptions('frames=1').settings,{video:f=>f.video,duration:f=>f.duration,maxFrameBytes:1<<20,geometry:{format:'yuv420p10le',width:9,height:3}});
 const passed=[...single.push(frames[0]!,5n)];expect(passed).toEqual([{frame:frames[0],pts:5n,duration:null}]);const done=single.end(null);expect([...done.frames]).toEqual([]);expect(done.statusPts).toBe(5n);
 expect(()=>createTmixConverter<Frame>(settings,{duration:f=>f.duration,maxFrameBytes:1,geometry:{format:'gray',width:1,height:1}})).toThrow(/pixel data/);
 expect(()=>createTmixConverter<Frame>(settings,{video:f=>f.video,duration:f=>f.duration})).toThrow(/allocation bound/);
 expect(()=>createTmixConverter<Frame>(settings,{video:f=>f.video,duration:f=>f.duration,maxFrameBytes:1<<20,geometry:{format:'yuv420p10le',width:4,height:4}})).toThrow(/yuv420p10le is not implemented/);
 // The fast-path sums are accounted with the scalar state.
 expect(converter.stateBytes).toBeGreaterThan(0);
});
it('declares tmix as a chain-only rate operator keeping its input clock and refusing layouts without eight-bit storage',()=>{
 expect(videoOperator('tmix')).toBe(tmixOperator);
 expect(tmixOperator).toMatchObject({role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true});
 expect(tmixPixelFormats).toContain('rgb24');expect(tmixPixelFormats).toContain('yuv420p10le');expect(tmixPixelFormats).not.toContain('pal8');expect(tmixPixelFormats).not.toContain('monow');expect(tmixPixelFormats).not.toContain('yuv420p10be');
 const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};expect(tmixOperator.rateClock!(parseTmixOptions(null),clock,'Parsed_tmix_0')).toEqual(clock);
 expect(()=>tmixOperator.validate!('yuv420p10le',parseTmixOptions(null))).toThrow(/tmix in pixel format yuv420p10le is not implemented/);
 expect(()=>tmixOperator.validate!('yuv420p10le',parseTmixOptions('frames=1'))).not.toThrow();
 expect(()=>tmixOperator.validate!('yuvj420p',parseTmixOptions(null))).not.toThrow();
});
