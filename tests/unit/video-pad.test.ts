import {expect,it} from 'vitest';
import {configurePad,padColorBytes,padIntConversion,padNativePixelFormats,padPixelFormats,padVideoFrame,parsePadOptions,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoPadSettings} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {negotiableFormat,executableFormat} from '../../packages/avfilter/src/video-ops/formats.js';
const failure=(args:string)=>{try{parsePadOptions(args);}catch(error){if(error instanceof VideoFilterParseError)return [error.exitCode,error.diagnostic,error.message];throw error;}throw new Error('parsed: '+args);};
const defaults={width:'iw',height:'ih',x:'0',y:'0',color:[0,0,0,255],aspect:{num:0,den:1}};
it('parses Native shorthand order, aliases, whitespace, trailing separators and last-wins overrides',()=>{
 expect(parsePadOptions(null)).toEqual(defaults);expect(parsePadOptions('')).toEqual(defaults);
 expect(parsePadOptions('12:10:2:1:0x4080c0:init:16/9')).toEqual({width:'12',height:'10',x:'2',y:'1',color:[0x40,0x80,0xc0,255],aspect:{num:16,den:9}});
 expect(parsePadOptions('w=iw+2:width=iw+4:h=ih:height=ih+2')).toMatchObject({width:'iw+4',height:'ih+2'});
 expect(parsePadOptions(' w = iw+2 : h = ih+2 :')).toMatchObject({width:'iw+2',height:'ih+2'});
 expect(parsePadOptions('12 :10:x=1:x=3:')).toMatchObject({width:'12',height:'10',x:'3'});
 expect(parsePadOptions('(ow-iw)/2:ih:(ow-iw)/2:(oh-ih)/2')).toMatchObject({width:'(ow-iw)/2',x:'(ow-iw)/2',y:'(oh-ih)/2'});
 expect(parsePadOptions('12:10:0:0:#AbCdEf80').color).toEqual([0xab,0xcd,0xef,0x80]);
 expect(parsePadOptions('color=black@0.5').color).toEqual([0,0,0,127]);
 expect(parsePadOptions('color=0x102030@0x40').color).toEqual([16,32,48,64]);
 expect(parsePadOptions('eval=0:aspect=3').aspect).toEqual({num:3,den:1});
 // Native's INT range check passes -0.0 against min 0, so signed zero spellings are eval=init.
 for(const value of ['-0','-00','+0'])expect(parsePadOptions(`12:10:2:2:eval=${value}`).x,value).toBe('2');
 expect(parsePadOptions('aspect=0').aspect).toEqual({num:0,den:1});
 expect(parsePadOptions('aspect=-16/-8').aspect).toEqual({num:2,den:1});
});
it('fails invalid options with the Native status and message, and refuses unimplemented ones',()=>{
 const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'pad': ${reason}`;
 expect(failure('w=10:bogus=1')).toEqual([8,'invalid-arguments',applying('bogus','Option not found')]);
 expect(failure('w=10:bogus=1:eval=2')).toEqual([8,'invalid-arguments',applying('bogus','Option not found')]);
 expect(failure('eval=2')).toEqual([222,'invalid-arguments',applying('eval','Result too large')]);
 expect(failure('eval=-1')).toEqual([222,'invalid-arguments',applying('eval','Result too large')]);
 for(const value of ['-1','-16/9','1/0'])expect(failure('aspect='+value)).toEqual([222,'invalid-arguments',applying('aspect','Result too large')]);
 for(const value of ['abc','0/0'])expect(failure('aspect='+value)).toEqual([234,'invalid-arguments',applying('aspect','Invalid argument')]);
 for(const value of ['0x12345','#ff00zz','0x','black@2','0xff0000@-1'])expect(failure('color='+value),value).toEqual([234,'invalid-arguments',applying('color','Invalid argument')]);
 expect(failure('1:2:3:4:black:init:0:9')).toEqual([234,'invalid-arguments',"No option name near '9'"]);
 const refused=(args:string,message:string)=>expect(failure(args),args).toEqual([1,'unsupported-filter',message]);
 refused('eval=frame','pad eval=frame is not implemented');refused('eval=1','pad eval=frame is not implemented');
 for(const color of ['red','random','ff0000','Black','0xff0000@abc'])refused('color='+color,'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] pad colors with an optional @alpha are implemented');
 refused('aspect=1.5','Only integer and N/D pad aspect values are implemented');refused('aspect=3/2*2','Only integer and N/D pad aspect values are implemented');
 refused('enable=1','pad generic option enable is not implemented');refused("w='iw'",'Quoted or escaped pad options are not implemented');
 refused('w=x+10',"pad width and height expressions reading x or y are not implemented: 'x+10'");refused('x=y*2:y=x','pad x and y expressions reading each other are not implemented');
 refused('12:10:x=x+2',"pad x expressions reading x are not implemented: 'x+2'");refused('12:10:y=y+2',"pad y expressions reading y are not implemented: 'y+2'");refused('12:10:x=x*0+2:y=y*0+2',"pad x expressions reading x are not implemented: 'x*0+2'");
 refused('w=max(iw\\,ih)','Quoted or escaped pad options are not implemented');refused('w=bessel(iw)',"pad expression 'bessel(iw)' uses a function that is not implemented");
});
const settings=(options:string)=>parsePadOptions(options);
const geometry=(options:string,format:string,width:number,height:number,sar?:{num:bigint;den:bigint}):string=>{
 try{const result=configurePad(settings(options),{format,width,height,...(sar?{sampleAspectRatio:sar}:{})},'darwin-arm64');return `w:${result.width} h:${result.height} x:${result.x} y:${result.y}`;}
 catch(error){if(error instanceof VideoFilterParseError){expect(error.exitCode).toBe(234);return error.message;}throw error;}
};
it('evaluates w, h, w, then x, y, x with zero fallbacks, aspect, centring and ff_draw_round_to_sub as Native configures them',()=>{
 // Each expectation is the pinned build's verbose "w:%d h:%d -> w:%d h:%d x:%d y:%d" line or its error.
 const rows:readonly [string,string,number,number,string,{num:bigint;den:bigint}?][]=[
  ['iw+5:ih+3:(ow-iw)/2:(oh-ih)/2','yuv420p',7,5,'w:12 h:8 x:2 y:0'],
  ['13:9:3:3','yuv420p',7,5,'w:12 h:8 x:2 y:2'],
  ['13:9:3:3','yuv422p',7,5,'w:12 h:9 x:2 y:3'],
  ['13:9:3:3','yuv444p',7,5,'w:13 h:9 x:3 y:3'],
  ['iw+3:ih+3:-1:-1','nv12',9,7,'w:12 h:10 x:0 y:0'],
  ['w=oh*2:h=ih+4','yuv420p',8,6,'w:20 h:10 x:0 y:0'],
  ['w=ow+1:h=ow','yuv420p',8,6,"Error when evaluating the expression 'ow'"],
  ['0:0','yuv420p',8,6,'w:8 h:6 x:0 y:0'],
  ['0:0:x=-1:y=-1','gray',7,5,'w:7 h:5 x:0 y:0'],
  ['iw+4:ih+4:x=y*2:y=1','yuv420p',8,6,'w:12 h:10 x:2 y:0'],
  ['iw+4:ih+4:x=100:y=-5','yuv420p',8,6,'w:12 h:10 x:2 y:2'],
  ['aspect=16/9','rgb24',7,5,'w:13 h:5 x:0 y:0',{num:2n,den:3n}],
  ['aspect=16/9','rgb24',7,5,'w:7 h:6 x:0 y:0',{num:3n,den:2n}],
  ['w=20:aspect=1','yuv420p',8,6,'w:20 h:20 x:0 y:0',{num:1n,den:1n}],
  ['iw*hsub+vsub:ih+a*2+sar+dar','yuv420p',8,6,'w:18 h:10 x:0 y:0'],
  ['iw+1.9:ih+1.5:0.9:0.9','gray',7,5,'w:8 h:6 x:0 y:0'],
  ['12:-2','yuv420p',8,6,'Padded dimensions cannot be smaller than input dimensions.'],
  ['12:10:x=10','yuv420p',8,6,'w:12 h:10 x:2 y:0'],
  ['iw+2:ih+2:x=-1:y=-1','yuva420p',7,7,'w:8 h:8 x:0 y:0'],
  // Unset SAR is 0/1: av_div_q gives 1/0 and av_rescale's INT64_MIN width fails the size check.
  ['aspect=16/9','yuv420p',8,6,'Padded dimensions cannot be smaller than input dimensions.'],
  ['0:0','yuv420p',7,5,'Padded dimensions cannot be smaller than input dimensions.'],
  ['9:9:2:2','yuv420p',7,5,'Input area 2:2:9:7 not within the padded area 0:0:8:8 or zero-sized'],
  ['9:7:2:1','yuv422p',7,5,'Input area 2:1:9:6 not within the padded area 0:0:8:7 or zero-sized'],
  ['foo','yuv420p',8,6,"Error when evaluating the expression 'foo'"],
  ['iw+2:ih+2:y=bar','yuv420p',8,6,"Error when evaluating the expression 'bar'"],
  ['0/0','yuv420p',8,6,"Error when evaluating the expression '0/0'"]
 ];
 for(const [options,format,width,height,expected,sar]of rows)expect(geometry(options,format,width,height,sar),`${format} ${width}x${height} ${options}`).toBe(expected);
});
it('pins the numeric profile of the C double to int conversions',()=>{
 for(const [value,arm,x86]of [[NaN,0,-2147483648],[2147483648,2147483647,-2147483648],[-3e9,-2147483648,-2147483648],[-2147483648.5,-2147483648,-2147483648],[2147483647.9,2147483647,2147483647],[-1.9,-1,-1]] as const){expect(padIntConversion(value,'darwin-arm64'),String(value)).toBe(arm);expect(padIntConversion(value,'linux-x64'),String(value)).toBe(x86);}
 // An infinite width: arm64 saturates to INT_MAX, which configures; x86-64 gives INT_MIN and fails the size check.
 const huge=parsePadOptions('w=1/0');
 expect(configurePad(huge,{format:'gray',width:8,height:6},'darwin-arm64').width).toBe(2147483647);
 expect(()=>configurePad(huge,{format:'gray',width:8,height:6},'linux-x64')).toThrow('Padded dimensions cannot be smaller than input dimensions.');
});
it('computes ff_draw_color bytes for the certified layouts',()=>{
 // Bytes read from pinned Native pad output borders (pad=4:4:2:2:<color> on 2x2 rawvideo).
 expect(padColorBytes('yuv420p',[0,0,0,255])).toEqual([[16],[128],[128]]);
 expect(padColorBytes('gray',[0,0,0,255])).toEqual([[0]]);
 expect(padColorBytes('gray',[255,0,0,255])).toEqual([[76]]);
 expect(padColorBytes('yuv444p',[255,0,0,255])).toEqual([[81],[90],[240]]);
 expect(padColorBytes('yuva420p',[0x40,0x80,0xc0,0x80])).toEqual([[116],[166],[95],[128]]);
 expect(padColorBytes('nv12',[255,128,0,192])).toEqual([[146],[53,193]]);
 expect(padColorBytes('rgb24',[1,2,3,4])).toEqual([[1,2,3]]);expect(padColorBytes('bgr24',[1,2,3,4])).toEqual([[3,2,1]]);
 expect(padColorBytes('rgba',[1,2,3,4])).toEqual([[1,2,3,4]]);expect(padColorBytes('bgra',[1,2,3,4])).toEqual([[3,2,1,4]]);
});
it('declares the ff_draw formats for negotiation and executes only the certified ones',()=>{
 const op=videoOperator('pad')!;
 expect(op.formats?.({name:'pad'} as never)).toBe(padNativePixelFormats);expect(padNativePixelFormats.every(negotiableFormat)).toBe(true);expect(new Set(padNativePixelFormats).size).toBe(padNativePixelFormats.length);
 expect([...padPixelFormats].sort()).toEqual(['bgr24','bgra','gray','nv12','rgb24','rgba','yuv420p','yuv422p','yuv444p','yuva420p']);
 for(const format of padPixelFormats){expect(padNativePixelFormats).toContain(format);expect(executableFormat(format)).toBe(true);expect(()=>op.validate!(format,{name:'pad'})).not.toThrow();}
 for(const format of ['gbrp','yuvj420p','nv21','argb','gray16le'])expect(()=>op.validate!(format,{name:'pad'}),format).toThrow(`pad pixel format ${format} is not implemented`);
 expect(op.paths).toEqual(['actor','timed']);expect(op.chainOnly).toBe(true);
});
const frame=(format:string,width:number,height:number,stride=0):VideoFrameData=>{const layout=pixelLayout(format,width,height),linesizes=layout.planes.map(plane=>plane.rowBytes+stride);return {width,height,pixelFormat:format,linesizes,planes:layout.planes.map((plane,index)=>Uint8Array.from({length:linesizes[index]!*plane.height},(_,i)=>(i*7+index*50+1)&255)),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};};
it('copies the input, keeps its last odd row and overwrites its last odd column with the right border',()=>{
 const configured=configurePad(settings('12:9:3:3:0x4080c0'),{format:'yuv420p',width:7,height:5},'darwin-arm64'),input=frame('yuv420p',7,5,3),output=padVideoFrame(input,configured,{maxFrameBytes:1<<16});
 expect([configured.width,configured.height,configured.x,configured.y,configured.inWidth,configured.inHeight]).toEqual([12,8,2,2,6,4]);
 expect([output.width,output.height,output.linesizes]).toEqual([12,8,[12,6,6]]);expect(output.pts).toEqual(input.pts);expect(output.planes[0]).not.toBe(input.planes[0]);
 const [y,u]=configured.fill,luma=output.planes[0]!,row=(n:number)=>Array.from(luma.subarray(n*12,n*12+12)),source=(n:number)=>Array.from(input.planes[0]!.subarray(n*10,n*10+7));
 expect(row(0)).toEqual(Array(12).fill(y![0]));
 // Rows 2..6 hold the input at x=2; column 8 (x + in_w) is the right border, so the seventh input sample is replaced.
 for(let n=0;n<5;n++)expect(row(2+n),String(n)).toEqual([y![0],y![0],...source(n).slice(0,6),...Array(4).fill(y![0])]);
 expect(row(7)).toEqual(Array(12).fill(y![0]));
 // Chroma: three input rows (the last covers the odd luma row) at chroma x=1, then the border from chroma column 4.
 const chroma=output.planes[1]!;for(let n=0;n<3;n++)expect(Array.from(chroma.subarray((1+n)*6,(1+n)*6+6)),String(n)).toEqual([u![0],...Array.from(input.planes[1]!.subarray(n*7,n*7+3)),u![0],u![0]]);
 expect(Array.from(chroma.subarray(0,6))).toEqual(Array(6).fill(u![0]));
 expect(()=>padVideoFrame(input,configured,{maxFrameBytes:100})).toThrow('Pad frame exceeds allocation limit');
 expect(()=>padVideoFrame(frame('yuv420p',8,5),configured,{maxFrameBytes:1<<16})).toThrow('Pad frame does not match the configured input link');
 expect(()=>padVideoFrame({...input,linesizes:[6,4,4]},configured,{maxFrameBytes:1<<16})).toThrow('Invalid pad plane stride or storage');
});
it('pads packed and semi-planar layouts with the component order of the format',()=>{
 for(const [format,expected]of [['bgra',[0xc0,0x80,0x40,0x80]],['rgb24',[0x40,0x80,0xc0]]] as const){
  const configured=configurePad(settings('iw+2:ih+1:1:1:0x4080c080'),{format,width:3,height:2},'darwin-arm64'),output=padVideoFrame(frame(format,3,2),configured,{maxFrameBytes:1<<16});
  expect([output.width,output.height]).toEqual([5,3]);expect(Array.from(output.planes[0]!.subarray(0,expected.length))).toEqual(expected);
 }
 const configured=configurePad(settings('iw+2:ih+2:-1:-1:0xff8000'),{format:'nv12',width:4,height:2},'darwin-arm64'),output=padVideoFrame(frame('nv12',4,2),configured,{maxFrameBytes:1<<16});
 expect([configured.x,configured.y,output.linesizes]).toEqual([0,0,[6,6]]);expect(Array.from(output.planes[1]!.subarray(4,6))).toEqual(configured.fill[1]);
});
it('keeps settings frozen and validates expression syntax at parse time with the pinned profile',()=>{
 const parsed:VideoPadSettings=parsePadOptions('iw+2');expect(Object.isFrozen(parsed)&&Object.isFrozen(parsed.color)&&Object.isFrozen(parsed.aspect)).toBe(true);
 // Syntax errors stay Native configuration errors (raised when the link is configured), not option errors.
 expect(parsePadOptions('w=foo').width).toBe('foo');expect(parsePadOptions('w=(1').width).toBe('(1');
});
