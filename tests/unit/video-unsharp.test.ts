import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,planTimedVideoGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {parseUnsharpOptions,unsharpOperator} from '../../packages/avfilter/src/video-ops/unsharp.js';
import {VideoFilterParseError} from '../../packages/avfilter/src/video-ops/descriptor.js';
import {unsharpParam,unsharpParamStateBytes,unsharpPixelFormats,unsharpSample,unsharpStateBytes,unsharpVideoFrame,VideoUnsharpError} from '../../packages/avfilter/src/video-unsharp.js';
import type {UnsharpSettings} from '../../packages/avfilter/src/video-unsharp.js';
const failure=(options:string)=>{try{parseUnsharpOptions(options);}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);const parse=error as VideoFilterParseError;return [parse.exitCode,parse.diagnostic,parse.message];}throw new Error('parsed '+options);};
const frame=(pixelFormat:string,width:number,height:number,fill:(plane:number,x:number,y:number)=>number,pad=0):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 return {width,height,pixelFormat,planes:layout.planes.map((plane,index)=>{const stride=plane.rowBytes+pad,data=new Uint8Array(stride*plane.height);for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++)data[y*stride+x]=fill(index,x,y);return data;}),linesizes:layout.planes.map(plane=>plane.rowBytes+pad),pts:{value:7n,timeBase:{num:1n,den:25n}},metadata:{colorRange:1}};
};
/** Direct form of the slice: the binomial (2*steps+1)-tap window per axis with clamped coordinates, then the int64 step in BigInt. */
const binomial=(n:number)=>{let row=[1];for(let i=0;i<n;i++)row=[...row,0].map((value,k)=>value+(k?row[k-1]!:0));return row;};
function reference(data:Uint8Array,stride:number,width:number,height:number,param:ReturnType<typeof unsharpParam>):number[]{
 if(!param.amount)return Array.from({length:width*height},(_,i)=>data[Math.floor(i/width)*stride+i%width]!);
 const wx=binomial(2*param.stepsX),wy=binomial(2*param.stepsY),out:number[]=[];
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  let sum=0;for(let j=-param.stepsY;j<=param.stepsY;j++)for(let i=-param.stepsX;i<=param.stepsX;i++){const yy=Math.min(Math.max(y+j,0),height-1),xx=Math.min(Math.max(x+i,0),width-1);sum+=wy[j+param.stepsY]!*wx[i+param.stepsX]!*data[yy*stride+xx]!;}
  const src=data[y*stride+x]!,blurred=Math.floor((sum+param.halfscale)/2**param.scalebits),res=src+Number((BigInt(src-blurred)*BigInt(param.amount))>>16n);out.push(Math.min(Math.max(res,0),255));
 }
 return out;
}
it('parses unsharp_options with native defaults, shorthand order, aliases, expressions, llrint sizes and fround amounts',()=>{
  const defaults=parseUnsharpOptions(null);expect(Object.isFrozen(defaults)).toBe(true);
  expect(defaults.luma).toEqual({msizeX:5,msizeY:5,amount:65536,stepsX:2,stepsY:2,scalebits:8,halfscale:128});
  expect(defaults.chroma).toEqual({msizeX:5,msizeY:5,amount:0,stepsX:2,stepsY:2,scalebits:8,halfscale:128});expect(defaults.alpha.amount).toBe(0);
  expect(parseUnsharpOptions('')).toEqual(defaults);
  const positional=parseUnsharpOptions('3:7:-2:9:11:5:13:9:0.5');
  expect([positional.luma.msizeX,positional.luma.msizeY,positional.luma.amount,positional.chroma.msizeX,positional.chroma.msizeY,positional.chroma.amount,positional.alpha.msizeX,positional.alpha.msizeY,positional.alpha.amount]).toEqual([3,7,-131072,9,11,327680,13,9,32768]);
  const long=parseUnsharpOptions('luma_msize_x=7:luma_msize_y=3:luma_amount=2:chroma_msize_x=3:chroma_msize_y=9:chroma_amount=-1:alpha_msize_x=11:alpha_msize_y=3:alpha_amount=0.25');
  expect(long).toEqual(parseUnsharpOptions('lx=7:ly=3:la=2:cx=3:cy=9:ca=-1:ax=11:ay=3:aa=0.25'));
  // A later value wins whatever its spelling; positional values stop at the first key.
  expect(parseUnsharpOptions('lx=9:luma_msize_x=3:la=4:luma_amount=0.5').luma).toMatchObject({msizeX:3,amount:32768});expect(parseUnsharpOptions('7:la=3:lx=5').luma).toMatchObject({msizeX:5,amount:196608});
  // AV_OPT_TYPE_INT: expressions with default/max/min and llrint half to even (an even size then fails in config_input).
  expect(parseUnsharpOptions('lx=2*2+1:ly=min:cx=default:cy=max/2+0.5').luma).toMatchObject({msizeX:5,msizeY:3});expect(parseUnsharpOptions('lx=4.5:ly=3.5').luma).toMatchObject({msizeX:4,msizeY:4});
  expect(parseUnsharpOptions('cx=max:cy=3').chroma).toMatchObject({msizeX:23,scalebits:24});
  // AV_OPT_TYPE_FLOAT: the double is range checked, stored with fround, then multiplied by 65536.0 and truncated.
  expect(parseUnsharpOptions('la=0.1').luma.amount).toBe(6553);expect(Math.fround(0.1)*65536).toBeGreaterThan(6553.6);
  expect(parseUnsharpOptions('la=1e-5').luma.amount).toBe(0);expect(parseUnsharpOptions('la=-0.00001').luma.amount).toBe(0);expect(parseUnsharpOptions('la=-1.00001').luma.amount).toBe(-65536);
  expect(parseUnsharpOptions('la=1dB').luma.amount).toBe(Math.trunc(Math.fround(10**(1/20))*65536));expect(parseUnsharpOptions('la=max:ca=min:aa=-0').luma.amount).toBe(327680);expect(parseUnsharpOptions('ca=min').chroma.amount).toBe(-131072);
  expect(unsharpOperator.parse!({name:'unsharp',options:'3:3'} as never).configuration.settings.luma.scalebits).toBe(4);
});
it('derives set_filter_param fields at the scalebits limit',()=>{
  expect(unsharpParam(13,13,1)).toEqual({msizeX:13,msizeY:13,amount:65536,stepsX:6,stepsY:6,scalebits:24,halfscale:8388608});
  expect(unsharpParam(23,3,5)).toMatchObject({stepsX:11,stepsY:1,scalebits:24,halfscale:1<<23,amount:327680});expect(unsharpParam(3,3,-2)).toMatchObject({scalebits:4,halfscale:8,amount:-131072});
  expect(parseUnsharpOptions('lx=13:ly=13').luma.scalebits).toBe(24);expect(parseUnsharpOptions('lx=23:ly=3:cx=3:cy=23').chroma.scalebits).toBe(24);
  for(const bad of [[2,3,1],[3,24,1],[3,3,5.5],[3,3,-2.5],[4.5,3,1],[3,3,Number.NaN]] as const)expect(()=>unsharpParam(bad[0],bad[1],bad[2]),bad.join()).toThrow(VideoUnsharpError);
});
it('fails with native statuses and messages and refuses unproven options after native errors',()=>{
  const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'unsharp': ${reason}`;
  for(const [options,status,message]of [['foo=1',8,applying('foo','Option not found')],['la=6',222,applying('la','Result too large')],['lx=2',222,applying('lx','Result too large')],['lx=24',222,applying('lx','Result too large')],['2',222,applying('luma_msize_x','Result too large')],
   ['la=inf',222,applying('la','Result too large')],['ay=-inf',222,applying('ay','Result too large')],['la=1/0',222,applying('la','Result too large')],['la=5.0000001',222,applying('la','Result too large')],['la=',234,applying('la','Invalid argument')],['la=nan',234,applying('la','Invalid argument')],['ca=0/0',234,applying('ca','Invalid argument')],['aa=foo',234,applying('aa','Invalid argument')],
   ['lx=23:ly=23',234,'luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25'],['lx=max',234,'luma matrix size (lx/2+ly/2)*2=26 greater than maximum value 25'],['cx=21:cy=7',234,'chroma matrix size (cx/2+cy/2)*2=26 greater than maximum value 25'],['ax=23:ay=5:aa=0',234,'alpha matrix size (ax/2+ay/2)*2=26 greater than maximum value 25'],
   ['3:3:1:3:3:0:3:3:0:1',234,"No option name near '1'"],['lx=3:4',234,"No option name near '4'"],['enable=1:la=9',222,applying('la','Result too large')],['threads=2:lx=23:ly=23',234,'luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25'],['foo=1:enable=1',8,applying('foo','Option not found')],
   ['enable=1:lx=4',234,'Invalid even size for luma matrix size 4x5'],['threads=1:cy=6',234,'Invalid even size for chroma matrix size 5x6'],['thread_type=slice:cy=4:ly=6',234,'Invalid even size for luma matrix size 5x6'],['extra_hw_frames=1:cx=4',234,'Invalid even size for chroma matrix size 4x5']] as const)
   expect(failure(options),options).toEqual([status,'invalid-arguments',message]);
  for(const [options,message]of [['enable=1','unsharp timeline (enable) is not implemented'],['threads=2','unsharp generic option threads is not implemented'],['thread_type=slice','unsharp generic option thread_type is not implemented'],['extra_hw_frames=1','unsharp generic option extra_hw_frames is not implemented'],
   ['/lx=3','unsharp option /lx (loading the value from a file) is not implemented'],['/lx=3:lx=4','unsharp option /lx (loading the value from a file) is not implemented'],["la='1'",'Quoted or escaped unsharp options are not implemented'],['la=1\\:2','Quoted or escaped unsharp options are not implemented'],['la=sin(1)+','unsharp la value "sin(1)+" is not implemented']] as const)
   expect(failure(options),options).toEqual([1,'unsupported-filter',message]);
});
it('computes the int64 multiply exactly at its edges',()=>{
  for(const scalebits of [4,8,16,24])for(const amount of [-131072,-65536,-1,1,6553,65536,327680])for(const src of [0,1,127,128,254,255])for(const blurred of [0,1,128,254,255]){
   const halfscale=2**(scalebits-1),tmp1=blurred*2**scalebits+(blurred===255?halfscale-1:blurred?-halfscale:0),expected=src+Number((BigInt(src-blurred)*BigInt(amount))>>16n);
   expect(((tmp1+halfscale)>>>0)>>>scalebits).toBe(blurred);expect(unsharpSample(src,tmp1,{amount,scalebits,halfscale}),`${src} ${blurred} ${amount} ${scalebits}`).toBe(Math.min(Math.max(expected,0),255));
  }
  // Floor (arithmetic) shift of negative products: (-1 * 1) >> 16 is -1.
  expect(unsharpSample(100,101*16-8,{amount:1,scalebits:4,halfscale:8})).toBe(99);expect(unsharpSample(255,0,{amount:327680,scalebits:24,halfscale:1<<23})).toBe(255);expect(unsharpSample(0,255*2**24,{amount:327680,scalebits:24,halfscale:1<<23})).toBe(0);
  expect(unsharpSample(255,0,{amount:-131072,scalebits:24,halfscale:1<<23})).toBe(0);expect(unsharpSample(10,200*2**24,{amount:-131072,scalebits:24,halfscale:1<<23})).toBe(255);
});
it('matches the direct-form slice on every plane, edge clamp and size into owned tight planes',()=>{
  let seed=99;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
  for(const [pixelFormat,width,height,options]of [['yuv420p',8,8,null],['yuv422p',7,5,'3:3:-2:3:3:1.3'],['yuv444p',9,4,'23:3:5:3:3:-0.7'],['yuva420p',5,9,'3:5:2.5:5:3:-1.5:4:6:0'],['yuv420p',13,24,'lx=13:ly=13:ca=1'],['yuv444p',1,4,'3:3:1:3:3:1']] as const){
   const settings=parseUnsharpOptions(options),input=frame(pixelFormat,width,height,()=>random(),3),layout=pixelLayout(pixelFormat,width,height);
   const out=unsharpVideoFrame(input,settings,{maxFrameBytes:1<<16});
   expect(out.linesizes).toEqual(layout.planes.map(plane=>plane.rowBytes));expect(out.pixelFormat).toBe(pixelFormat);expect(out.pts).toEqual(input.pts);expect(out.pts).not.toBe(input.pts);expect(out.metadata).toEqual({colorRange:1});
   const params=[settings.luma,settings.chroma,settings.chroma,settings.alpha];
   for(const [index,plane]of layout.planes.entries()){
    expect(out.planes[index]!.buffer,pixelFormat).not.toBe(input.planes[index]!.buffer);expect(out.planes[index]!.length).toBe(plane.bytes);
    expect([...out.planes[index]!],`${pixelFormat} ${width}x${height} ${options} plane ${index}`).toEqual(reference(input.planes[index]!,input.linesizes[index]!,plane.width,plane.height,params[index]!));
   }
  }
  // Amount 0 copies the plane; flat planes are unchanged by any amount.
  const flat=frame('yuv420p',8,8,plane=>plane*50+30);expect(unsharpVideoFrame(flat,parseUnsharpOptions('3:3:5:3:3:-2'),{maxFrameBytes:1<<10}).planes.map(plane=>[...new Set(plane)])).toEqual([[30],[80],[130]]);
});
it('bounds the frame and the sc/sr workspace by maxFrameBytes and observes the abort signal per row',()=>{
  const settings=parseUnsharpOptions('lx=13:ly=13:cx=3:cy=5'),input=frame('yuv420p',16,24,(_p,x,y)=>x*9+y);
  // sc: 2*steps_y rows of width + 2*steps_x uint32 per parameter, plus 62 sr entries; luma 16 wide, chroma 8 wide.
  expect(unsharpParamStateBytes(settings.luma,16)).toBe(4*(12*28+62));expect(unsharpStateBytes(settings,'yuv420p',16,24)).toBe(4*(12*28+62)+4*(4*10+62));expect(unsharpStateBytes(settings,'yuva420p',16,24)).toBe(unsharpStateBytes(settings,'yuv420p',16,24));
  const bytes=unsharpStateBytes(settings,'yuv420p',16,24);expect(bytes).toBeGreaterThan(576);
  expect(()=>unsharpVideoFrame(input,settings,{maxFrameBytes:575})).toThrow('frame exceeds allocation limit');expect(()=>unsharpVideoFrame(input,settings,{maxFrameBytes:bytes-1})).toThrow('workspace exceeds allocation limit');
  expect(unsharpVideoFrame(input,settings,{maxFrameBytes:bytes}).planes[0]!.length).toBe(384);
  expect(()=>unsharpVideoFrame(frame('yuv420p',16,24,()=>0,40),settings,{maxFrameBytes:bytes})).toThrow('input plane storage exceeds');
  const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>unsharpVideoFrame(input,settings,{maxFrameBytes:1<<16,signal:controller.signal})).toThrow('stop');
  // One check before the frame, then one per row: the first luma row (y = -steps_y) is the third check.
  let calls=0;const late={get aborted(){return false;},throwIfAborted(){if(++calls>3)throw new Error('late stop');}} as unknown as AbortSignal;expect(()=>unsharpVideoFrame(input,settings,{maxFrameBytes:1<<16,signal:late})).toThrow('late stop');expect(calls).toBe(4);
});
it('rejects uncertified layouts, short inputs, alpha amounts, malformed storage and settings explicitly',()=>{
  const settings=parseUnsharpOptions('3:3');
  for(const pixelFormat of ['gray','nv12','rgb24','gbrp'])expect(()=>unsharpVideoFrame(frame(pixelFormat,4,4,()=>0),settings,{maxFrameBytes:1<<10}),pixelFormat).toThrow('is not implemented');
  expect(()=>unsharpVideoFrame({...frame('yuva420p',4,4,()=>0),pixelFormat:'yuva444p'},settings,{maxFrameBytes:1<<10})).toThrow('Unsupported video pixel format: yuva444p');
  expect(()=>unsharpVideoFrame(frame('yuv420p',4,3,()=>0),settings,{maxFrameBytes:1<<10})).toThrow('rows is not implemented');expect(unsharpVideoFrame(frame('yuv420p',4,4,()=>0),settings,{maxFrameBytes:1<<10}).height).toBe(4);
  expect(()=>unsharpVideoFrame(frame('yuva420p',4,4,()=>0),parseUnsharpOptions('3:3:aa=0.5'),{maxFrameBytes:1<<10})).toThrow('nonzero alpha amount');expect(unsharpVideoFrame(frame('yuv420p',4,4,()=>0),parseUnsharpOptions('3:3:aa=0.5'),{maxFrameBytes:1<<10}).planes.length).toBe(3);
  expect(()=>unsharpVideoFrame(frame('yuv420p',4,4,()=>0),parseUnsharpOptions('lx=4'),{maxFrameBytes:1<<10})).toThrow('Invalid even size for luma matrix size 4x5');
  const good=frame('yuv420p',4,4,()=>9);
  expect(()=>unsharpVideoFrame({...good,planes:good.planes.slice(0,2)},settings,{maxFrameBytes:1<<10})).toThrow('plane count');expect(()=>unsharpVideoFrame({...good,linesizes:[3,2,2]},settings,{maxFrameBytes:1<<10})).toThrow('stride or storage');
  expect(()=>unsharpVideoFrame({...good,planes:[new Uint8Array(15),good.planes[1]!,good.planes[2]!]},settings,{maxFrameBytes:1<<10})).toThrow('stride or storage');expect(()=>unsharpVideoFrame({...good,pts:{value:0n,timeBase:{num:0n,den:1n}}},settings,{maxFrameBytes:1<<10})).toThrow('time base');
  for(const bad of [{...settings,luma:{...settings.luma,scalebits:5}},{...settings,chroma:{...settings.chroma,amount:327681}},{...settings,alpha:{...settings.alpha,stepsX:3}},{luma:settings.luma,chroma:settings.chroma}])expect(()=>unsharpVideoFrame(good,bad as UnsharpSettings,{maxFrameBytes:1<<10})).toThrow('Invalid unsharp settings');
});
it('declares the native pix_fmts in declared order and plans every path with its refusals before output',()=>{
  expect(unsharpPixelFormats).toEqual('yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le yuv420p yuv422p yuv444p yuv410p yuv411p yuv440p yuvj420p yuvj422p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p16le yuv422p16le yuv444p16le yuvj444p yuvj440p'.split(' '));
  const op=videoOperator('unsharp')!;expect(op).toBe(unsharpOperator);expect(op.role).toBe('frame');expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(op.refusesCommands).toBe(true);expect(op.timeline).toBeUndefined();expect(op.chainOnly).toBeUndefined();
  const plan=compileVideoFilterChain('unsharp,hflip,unsharp=3:3:-1').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['unsharp','hflip','unsharp']);
  expect(compileVideoFilterChain('unsharp=3:3').plan('nv12',4,4).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['unsharp','yuv420p']]);
  expect(compileVideoFilterChain('unsharp=3:3').plan('rgb24',4,4).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv444p'],['unsharp','yuv444p']]);
  const timed=(description:string,format='yuv420p',height=8)=>planTimedVideoGraph(description,[{geometry:{format,width:8,height},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}}],[null]);
  expect(timed('unsharp').nodes.length).toBeGreaterThan(0);
  for(const [description,format,height,message]of [['unsharp','gray',8,'negotiates yuvj444p, which is not implemented'],['unsharp','bgra',8,'negotiates yuva444p, which is not implemented'],['unsharp','yuv420p',7,'rows is not implemented'],['unsharp=aa=1','yuva420p',8,'nonzero alpha amount'],['unsharp=cy=4','yuv420p',8,'Invalid even size for chroma matrix size 5x4']] as const){
   expect(()=>compileVideoFilterChain(description).plan(format,8,height),`linear ${description} ${format}`).toThrow(message);
   expect(()=>compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width:8,height},[null]),`graph ${description} ${format}`).toThrow(message);
   expect(()=>timed(description,format,height),`timed ${description} ${format}`).toThrow(message);
  }
  // The planners keep the configuration error's Native status, and the refusals their diagnostic.
  const caught=(run:()=>unknown)=>{try{run();}catch(error){return error;}throw new Error('planned');};
  expect(caught(()=>timed('unsharp=lx=4'))).toMatchObject({exitCode:234,diagnostic:'invalid-arguments',message:'Invalid even size for luma matrix size 4x5'});
  expect(caught(()=>timed('unsharp=enable=1:lx=4'))).toMatchObject({exitCode:234,diagnostic:'invalid-arguments',message:'Invalid even size for luma matrix size 4x5'});
  expect(caught(()=>compileVideoFilterChain('unsharp=threads=1:cy=6').plan('yuv420p',8,8))).toMatchObject({exitCode:234,message:'Invalid even size for chroma matrix size 5x6'});
  expect(caught(()=>timed('unsharp','yuv420p',7))).toMatchObject({exitCode:1,diagnostic:'unsupported-filter'});
});
