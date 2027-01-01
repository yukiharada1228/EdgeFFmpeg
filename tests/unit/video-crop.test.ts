import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import {validateVideoOperator} from '../../packages/avfilter/src/video-ops/registry.js';
import type {VideoOperatorDescriptor} from '@edge-ffmpeg/avfilter';
import {parseCropOptions,cropOperator} from '../../packages/avfilter/src/video-ops/crop.js';
import {cropFormats} from '../../packages/avfilter/src/video-ops/formats.js';
import {cropExecutableFormats,cropRectangleFits,cropUndefinedName,cropVideoFrame,VideoCropError} from '../../packages/avfilter/src/video-crop.js';
import {CropConfigurationError,createCrop,cropVariables} from '../../packages/avfilter/src/activation/crop.js';
const frame=(format:string,width:number,height:number,pts:bigint|null=0n,metadata:Record<string,unknown>={}):VideoFrameData=>{
 const layout=pixelLayout(format,width,height);let seed=width*7+height;
 const data=Uint8Array.from({length:layout.bytes},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
 return {width,height,pixelFormat:format,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:pts===null?null:{value:pts,timeBase:{num:1n,den:25n}},metadata};
};
/** A direct per-sample reference: plane p, row r, byte c of the output read from the input at the vf_crop offsets. */
const reference=(input:VideoFrameData,x:number,y:number,width:number,height:number)=>{
 const out=pixelLayout(input.pixelFormat,width,height),source=pixelLayout(input.pixelFormat,input.width,input.height),chroma={yuv420p:[1,1],yuva420p:[1,1],nv12:[1,1],nv21:[1,1],yuv422p:[1,0],yuv420p10le:[1,1],yuv420p16le:[1,1],p010le:[1,1],yuv422p10le:[1,0]}[input.pixelFormat as 'yuv420p']??[0,0];
 return out.planes.map((plane,p)=>{if(input.pixelFormat==='pal8'&&p===1)return Array.from(input.planes[1]!.subarray(0,1024));const step=source.planes[p]!.rowBytes/source.planes[p]!.width,sub=p===1||p===2,column=sub?(x*step)>>chroma[0]!:x*step,row=sub?y>>chroma[1]!:y;
  return Array.from({length:plane.height*plane.rowBytes},(_,i)=>input.planes[p]![(row+Math.floor(i/plane.rowBytes))*input.linesizes[p]!+column+i%plane.rowBytes]!);});
};
it('parses Native shorthand and named options with later values winning, and keeps the defaults',()=>{
 expect(parseCropOptions(null)).toEqual({name:'crop',cropWidth:'iw',cropHeight:'ih',cropX:'(iw-ow)/2',cropY:'(ih-oh)/2',cropExact:false,cropKeepAspect:false});
 expect(parseCropOptions('4:2:1:3:1:yes')).toMatchObject({cropWidth:'4',cropHeight:'2',cropX:'1',cropY:'3',cropKeepAspect:true,cropExact:true});
 expect(parseCropOptions('w=4:out_w=6:w=3:h=2:out_h=5:exact=on:exact=0')).toMatchObject({cropWidth:'3',cropHeight:'5',cropExact:false});
 expect(parseCropOptions('out_w=iw/2:x=y:y=1')).toMatchObject({cropWidth:'iw/2',cropX:'y',cropY:'1'});
 expect(Object.isFrozen(parseCropOptions('4:4'))).toBe(true);
 // pos is not a vf_crop variable in 9.0.2: Native fails av_expr_parse in config_input, so the scoped parser defers it to geometry.
 expect(cropVariables).not.toContain('pos');expect(parseCropOptions('4:4:x=pos+1')).toMatchObject({cropX:'pos+1'});
});
it('raises Native option errors with their statuses and refuses what the scoped paths cannot reproduce',()=>{
 const failure=(options:string)=>{try{parseCropOptions(options);}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);const e=error as VideoFilterParseError;return [e.exitCode,e.diagnostic,e.message];}throw new Error('accepted '+options);};
 expect(failure('foo=1')).toEqual([8,'invalid-arguments',"Error applying option 'foo' to filter 'crop': Option not found"]);
 expect(failure('enable=1:foo=1')).toEqual([8,'invalid-arguments',"Error applying option 'foo' to filter 'crop': Option not found"]);
 expect(failure('4:4:1:1:1:1:9:8')).toEqual([234,'invalid-arguments',"No option name near '9:8'"]);
 expect(failure('w=4:5')).toEqual([234,'invalid-arguments',"No option name near '5'"]);
 expect(failure('keep_aspect=2')).toEqual([234,'invalid-arguments',"Error applying option 'keep_aspect' to filter 'crop': Invalid argument"]);
 expect(failure('exact=foo')).toEqual([234,'invalid-arguments',"Error applying option 'exact' to filter 'crop': Invalid argument"]);
 expect(failure('enable=1')).toEqual([176,'invalid-arguments',"Timeline ('enable' option) not supported with filter 'crop'"]);
 expect(failure('threads=2')).toEqual([1,'unsupported-filter','crop generic option threads is not implemented']);
 expect(failure('w=1+')).toEqual([1,'unsupported-filter',"crop expression '1+' is not implemented"]);
 // Per-frame state is parsed and refused by geometry after Native's configuration errors.
 for(const [options,reason]of [['4:4:x=n','n or t'],['4:4:y=t*10','n or t'],['4:4:x=st(0\\,1)','st, ld'],['4:4:x=random(0)','st, ld'],['4:4:x=time(0)','st, ld'],['4:4:x=x+1','feed back'],['4:4:y=y','feed back'],['4:4:x=y:y=x','feed back'],
  ["w=mod(time(0)*1000000\\,16)+1:h=2",'time()'],['h=time(0):w=4','time()']] as const)
  expect(parseCropOptions(options).cropRefusal,options).toContain(reason);
 for(const options of ['4:4:x=y:y=1','4:4:x=1:y=x+1','4:4:x=ow/2:y=dar*2','w=n+4:h=4','w=4+random(0)*4:h=2','w=st(0\\,5)+ld(0):h=2'])expect(parseCropOptions(options).cropRefusal,options).toBeUndefined();
});
it('names the first undefined constant or unknown function as eval.c parse_primary does',()=>{
 expect(cropUndefinedName('pos+1',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'pos+1'");
 expect(cropUndefinedName('1+pos',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'pos'");
 expect(cropUndefinedName('foo(1)+pos',cropVariables)?.message).toBe("Unknown function in 'foo(1)+pos'");
 expect(cropUndefinedName('pos+mod(1,2)',cropVariables)?.message).toBe("Unknown function in 'pos+mod(1,2)'");
 for(const known of ['iw*2','mod(n,2)+PI','1e5+0x10+2k','trunc(dar*4)','1dB+1kiB+2B'])expect(cropUndefinedName(known,cropVariables),known).toBeNull();
 // av_strtod postfixes consume the first letter of what looks like a name: '2pos' is 2 pico + 'os'.
 expect(cropUndefinedName('2pos',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'os'");
 expect(cropUndefinedName('1.5foo',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'oo'");
 expect(cropUndefinedName('0xg',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'xg'");
 expect(cropUndefinedName('3nan',cropVariables)?.message).toBe("Undefined constant or missing '(' in 'an'");
});
it('reports config_input failures with Native messages from geometry and repeats them per frame',()=>{
 const geometry=(options:string,format:string,width:number,height:number,aspect?:{num:bigint;den:bigint})=>{try{return cropOperator.geometry!(parseCropOptions(options),[{format,width,height,...(aspect?{sampleAspectRatio:aspect}:{})}]);}catch(error){return (error as Error).message;}};
 expect(geometry('16:2','gray',8,8)).toBe("Invalid too big or non positive size for width '16' or height '2'");
 expect(geometry('4:0','gray',8,8)).toBe("Invalid too big or non positive size for width '4' or height '0'");
 expect(geometry('1:1','yuv420p',8,8)).toBe("Invalid too big or non positive size for width '0' or height '0'");
 expect(geometry('3:3','yuv420p',8,8)).toEqual({width:2,height:2});expect(geometry('3:3:exact=1','yuv420p',8,8)).toEqual({width:3,height:3});expect(geometry('3:3','yuv422p',8,8)).toEqual({width:2,height:3});
 expect(geometry('w=nan','gray',8,8)).toBe("Error when evaluating the expression 'nan'");
 expect(geometry('w=2pos:h=2','gray',8,8)).toBe("Error when evaluating the expression '2pos'");
 expect(geometry('w=1.5foo:h=2','gray',8,8)).toBe("Error when evaluating the expression '1.5foo'");
 expect(geometry('h=0/0','gray',8,8)).toBe("Error when evaluating the expression '0/0'");
 expect(geometry('w=1/0','gray',8,8)).toBe("Too big value or invalid expression for out_w/ow or out_h/oh. Maybe the expression for out_w:'1/0' or for out_h:'ih' is self-referencing.");
 expect(geometry('w=oh:h=ow','gray',8,8)).toBe("Error when evaluating the expression 'ow'");
 expect(geometry('4:4:x=pos','gray',8,8)).toBe("Undefined constant or missing '(' in 'pos'");
 expect(geometry('16:4:x=n','gray',8,8)).toBe("Invalid too big or non positive size for width '16' or height '4'");
 expect(geometry('4:4:x=n','gray',8,8)).toContain('n or t need per-frame state');
 expect(geometry('w=4*sar:h=4','gray',8,8,{num:2n,den:1n})).toContain('sar or dar on a non-square');
 expect(geometry('w=4*sar:h=4','gray',8,8,{num:1n,den:1n})).toEqual({width:4,height:4});
 expect(geometry('4:3:keep_aspect=1','gray',8,8,{num:1n,den:1n})).toContain('keep_aspect that changes');
 expect(geometry('4:3:keep_aspect=1','gray',8,8)).toEqual({width:4,height:3});expect(geometry('8:8:keep_aspect=1','gray',8,8,{num:3n,den:2n})).toEqual({width:8,height:8});
 expect(geometry('5:3:3:1:exact=1','nv12',8,6)).toContain('line padding');expect(geometry('5:3:2:1:exact=1','nv12',8,6)).toEqual({width:5,height:3});
 expect(geometry('4:4','yuv410p',8,8)).toBe('crop pixel format yuv410p is not implemented');
 // The frame function repeats the refusal for frames that reach it without a plan.
 expect(()=>cropOperator.frame!(frame('gray',8,8),parseCropOptions('4:4:x=n'),{maxFrameBytes:1<<16})).toThrow('n or t need per-frame state');
 expect(()=>cropOperator.frame!(frame('gray',8,8),parseCropOptions('16:4'),{maxFrameBytes:1<<16})).toThrow("Invalid too big or non positive size for width '16' or height '4'");
 expect(()=>cropOperator.frame!(frame('gray',8,8,0n,{sampleAspectRatio:{num:1n,den:1n}}),parseCropOptions('4:3:keep_aspect=1'),{maxFrameBytes:1<<16})).toThrow('keep_aspect that changes');
 expect(()=>createCrop({width:8,height:8,format:'gray',outWidth:'16',numericProfile:'darwin-arm64',timeBase:{num:1n,den:25n},maxFrameBytes:1<<16})).toThrow(CropConfigurationError);
});
it('copies the vf_crop rectangles into owned tight planes for every executable format without touching the input',()=>{
 expect(cropFormats).toContain('pal8');expect(cropFormats).not.toContain('monob');expect(cropFormats).not.toContain('yuyv422');expect(cropFormats).not.toContain('uyvy422');expect(cropFormats.indexOf('yuv420p')).toBe(0);
 let checked=0;
 for(const format of cropExecutableFormats)for(const [x,y,width,height]of [[0,0,8,6],[2,2,4,2],[3,1,3,3],[1,3,7,3]] as const){
  const input=frame(format,8,6),snapshot=input.planes.map(plane=>Uint8Array.from(plane)),output=pixelLayout(format,width,height);
  if(!cropRectangleFits(pixelLayout(format,8,6),output,x,y)){expect(()=>cropVideoFrame(input,{x,y,width,height},{maxFrameBytes:1<<16}),format).toThrow(VideoCropError);continue;}
  const result=cropVideoFrame(input,{x,y,width,height},{maxFrameBytes:1<<16});
  expect([result.width,result.height,result.pixelFormat],format).toEqual([width,height,format]);expect(result.linesizes).toEqual(output.planes.map(plane=>plane.rowBytes));
  expect(result.planes.map(plane=>Array.from(plane)),`${format} ${x},${y} ${width}x${height}`).toEqual(reference(input,x,y,width,height));
  for(const [index,plane]of result.planes.entries())expect(input.planes.some(source=>source.buffer===plane.buffer),format+index).toBe(false);
  expect(input.planes,format).toEqual(snapshot);checked++;
 }
 expect(checked).toBeGreaterThan(50);
});
it('bounds crop frames by maxFrameBytes, rejects malformed planes and strides and observes the abort signal per row',()=>{
 const input=frame('yuv420p',8,8),rect={x:2,y:2,width:4,height:4};
 expect(()=>cropVideoFrame(input,rect,{maxFrameBytes:23})).toThrow('Crop frame exceeds allocation limit');
 expect(()=>cropVideoFrame(input,rect,{maxFrameBytes:24+1})).toThrow('Crop input plane storage exceeds allocation limit');
 expect(cropVideoFrame(input,rect,{maxFrameBytes:96}).planes.map(plane=>plane.length)).toEqual([16,4,4]);
 for(const maxFrameBytes of [0,-1,1.5,NaN])expect(()=>cropVideoFrame(input,rect,{maxFrameBytes})).toThrow('Invalid crop frame budget');
 expect(()=>cropVideoFrame({...input,linesizes:[7,4,4]},rect,{maxFrameBytes:1<<16})).toThrow('Invalid crop plane stride or storage');
 expect(()=>cropVideoFrame({...input,linesizes:[8,4,1.5]},rect,{maxFrameBytes:1<<16})).toThrow('Invalid crop plane stride or storage');
 expect(()=>cropVideoFrame({...input,planes:[input.planes[0]!,input.planes[1]!,input.planes[2]!.subarray(0,15)]},rect,{maxFrameBytes:1<<16})).toThrow('Invalid crop plane stride or storage');
 expect(()=>cropVideoFrame({...input,planes:input.planes.slice(0,2),linesizes:input.linesizes.slice(0,2)},rect,{maxFrameBytes:1<<16})).toThrow('Invalid crop plane count');
 expect(()=>cropVideoFrame(input,{x:5,y:0,width:4,height:4},{maxFrameBytes:1<<16})).toThrow('Crop rectangle exceeds the frame');
 expect(()=>cropVideoFrame(input,{x:-1,y:0,width:4,height:4},{maxFrameBytes:1<<16})).toThrow('Crop rectangle exceeds the frame');
 expect(()=>cropVideoFrame(frame('yuv410p' as never,8,8),rect,{maxFrameBytes:1<<16})).toThrow();
 // Padded strides read the visible bytes only.
 const padded={...input,planes:[new Uint8Array(16*8).map((_,i)=>i%16<8?input.planes[0]![(i>>4)*8+i%16]!:255),input.planes[1]!,input.planes[2]!],linesizes:[16,4,4]};
 expect(cropVideoFrame(padded,rect,{maxFrameBytes:1<<16}).planes.map(plane=>Array.from(plane))).toEqual(cropVideoFrame(input,rect,{maxFrameBytes:1<<16}).planes.map(plane=>Array.from(plane)));
 const controller=new AbortController(),reason=new Error('stop');controller.abort(reason);
 expect(()=>cropVideoFrame(input,rect,{maxFrameBytes:1<<16,signal:controller.signal})).toThrow(reason);
 let rows=0;const counting={aborted:false,reason:undefined,throwIfAborted(){if(++rows>3)throw new Error('row abort');}} as unknown as AbortSignal;
 expect(()=>cropVideoFrame(input,rect,{maxFrameBytes:1<<16,signal:counting})).toThrow('row abort');
});
it('runs one timed instance per stream with n counting its frames and t in the link time base',()=>{
 const step=cropOperator.timedGeometry!(cropOperator.parseTimed!({name:'crop',options:'4:2:x=mod(n*2\\,iw-ow):y=t*10',instance:null} as never).configuration,{input:{format:'gray',width:10,height:8},inputs:[{format:'gray',width:10,height:8}],outputFormat:'gray',numericProfile:'darwin-arm64',upstream:['source']}).step!;
 const instance=cropOperator.instance!(step as never,{num:1n,den:25n}),source=[0n,1n,2n,3n,4n].map(pts=>frame('gray',10,8,pts));
 const outputs=source.map(input=>instance.frame(input,{maxFrameBytes:1<<16}));
 const positions=source.map((_input,n)=>[(n*2)%6,Math.min(6,Math.round(n/25*10))]);
 expect(outputs.map(output=>Array.from(output.planes[0]!))).toEqual(source.map((input,n)=>reference(input,positions[n]![0]!,positions[n]![1]!,4,2)[0]));
 // A fresh instance restarts n at 0; t still follows the pts (3/25 s gives y = 1).
 const again=cropOperator.instance!(step as never,{num:1n,den:25n});expect(Array.from(again.frame(source[3]!,{maxFrameBytes:1<<16}).planes[0]!)).toEqual(reference(source[3]!,0,1,4,2)[0]);
 expect(instance.stateBytes).toBeGreaterThan(0);
});
it('flags crop on every path, keeps actorFrame for actors and allows instance beside frame only',()=>{
 expect(videoOperator('crop')!.paths).toEqual(['linear','graph','stream','actor','timed']);expect(cropOperator.actorFrame).toBeTypeOf('function');
 const base={name:'probe',role:'frame',examples:['probe'],parse:()=>({inputs:1,outputs:1,configuration:{name:'probe'}}),instance:()=>({stateBytes:0,frame:(value:VideoFrameData)=>value})} as const;
 expect(()=>validateVideoOperator({...base,paths:['linear','timed']} as unknown as VideoOperatorDescriptor)).toThrow('no frame function for linear');
 expect(()=>validateVideoOperator({...base,paths:['linear','timed'],frame:(value:VideoFrameData)=>value} as unknown as VideoOperatorDescriptor)).not.toThrow();
 expect(compileVideoFilterChain('crop=4:2').plan('gray',8,8).stages.map(stage=>[stage.operation,stage.width,stage.height])).toEqual([['crop',4,2]]);
 expect(compileVideoFilterGraph('[0:v]crop=w=iw/2:x=1[o]').plan({format:'gray',width:8,height:8},[null]).negotiated.nodes.length).toBeGreaterThan(0);
});
