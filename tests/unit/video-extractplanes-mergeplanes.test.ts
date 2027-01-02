import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator,VideoFilterInitError} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {extractplanesLayout,extractplanesOutputFormats,extractplanesVideoFrame,parseExtractplanesOptions} from '../../packages/avfilter/src/video-ops/extractplanes.js';
import {mergeplanesGeometry,mergeplanesInputFormats,mergeplanesPlaneCount,mergeplanesVideoFrame,parseMergeplanesOptions} from '../../packages/avfilter/src/video-ops/mergeplanes.js';
/** A frame with padded strides and position-dependent bytes. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5+3)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{interlaced:false}};
};
/** Independent restatement of extract_plane per format: [bytes per sample, packed step (0 for planar), component index per
 * plane letter, log2 chroma w/h] written out from pixdesc.c rather than derived from the port's tables. */
const layouts:Record<string,{readonly size:number;readonly step:number;readonly index:Readonly<Record<string,number>>;readonly cw:number;readonly ch:number}>={
 yuv420p:{size:1,step:0,index:{y:0,u:1,v:2},cw:1,ch:1},yuv422p:{size:1,step:0,index:{y:0,u:1,v:2},cw:1,ch:0},yuv444p:{size:1,step:0,index:{y:0,u:1,v:2},cw:0,ch:0},
 yuva420p:{size:1,step:0,index:{y:0,u:1,v:2,a:3},cw:1,ch:1},gray:{size:1,step:0,index:{y:0},cw:0,ch:0},gbrp:{size:1,step:0,index:{g:0,b:1,r:2},cw:0,ch:0},
 rgb24:{size:1,step:3,index:{r:0,g:1,b:2},cw:0,ch:0},bgr24:{size:1,step:3,index:{b:0,g:1,r:2},cw:0,ch:0},rgba:{size:1,step:4,index:{r:0,g:1,b:2,a:3},cw:0,ch:0},
 bgra:{size:1,step:4,index:{b:0,g:1,r:2,a:3},cw:0,ch:0},argb:{size:1,step:4,index:{a:0,r:1,g:2,b:3},cw:0,ch:0},abgr:{size:1,step:4,index:{a:0,b:1,g:2,r:3},cw:0,ch:0},
 rgb0:{size:1,step:4,index:{r:0,g:1,b:2},cw:0,ch:0},'0bgr':{size:1,step:4,index:{b:1,g:2,r:3},cw:0,ch:0},ya8:{size:1,step:2,index:{y:0},cw:0,ch:0},
 yuv420p10le:{size:2,step:0,index:{y:0,u:1,v:2},cw:1,ch:1},yuv444p10le:{size:2,step:0,index:{y:0,u:1,v:2},cw:0,ch:0},gray16le:{size:2,step:0,index:{y:0},cw:0,ch:0},
};
const naive=(input:VideoFrameData,letter:string)=>{
 const d=layouts[input.pixelFormat]!,index=d.index[letter]!,chroma=d.step===0&&(index===1||index===2)&&!input.pixelFormat.startsWith('gbrp'),width=chroma?Math.ceil(input.width/2**d.cw):input.width,height=chroma?Math.ceil(input.height/2**d.ch):input.height,out:number[]=[];
 for(let y=0;y<height;y++)for(let x=0;x<width;x++)for(let b=0;b<d.size;b++)out.push(d.step?input.planes[0]![y*input.linesizes[0]!+x*d.step+index*d.size+b]!:input.planes[index]![y*input.linesizes[index]!+x*d.size+b]!);
 return {width,height,data:Uint8Array.from(out),alpha:(d.step?index:index)===3};
};
const tight=(value:VideoFrameData)=>{const layout=pixelLayout(value.pixelFormat,value.width,value.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(value.planes[index]!.subarray(y*value.linesizes[index]!,y*value.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
it('parses extractplanes planes flags like av_opt_set and init: default r, accumulation, plane indices and pad counts',()=>{
 const planes=(args:string|null)=>{const step=parseExtractplanesOptions(args);return [step.requested,step.planes];};
 expect(planes(null)).toEqual([1,[0]]);expect(planes('y')).toEqual([0x10,[0]]);expect(planes('y+u+v')).toEqual([0x70,[0,1,2]]);
 expect(planes('+y')).toEqual([0x11,[0]]);expect(planes('planes=a+v+y')).toEqual([0x58,[0,2,3]]);expect(planes('r+g+b+a')).toEqual([15,[0,1,2,3]]);
 expect(planes('y+r')).toEqual([0x11,[0]]);expect(planes('0x22')).toEqual([0x22,[1]]);expect(planes('y+u-u')).toEqual([0x10,[0]]);
 expect(()=>parseExtractplanesOptions('foo')).toThrow(VideoFilterInitError);expect(()=>parseExtractplanesOptions('foo')).toThrow('Unable to parse "planes" option value "foo"');
 expect(()=>parseExtractplanesOptions('planes=y:bar=1')).toThrow("Error applying option 'bar' to filter 'extractplanes': Option not found");
 expect(()=>parseExtractplanesOptions('y:enable=1')).toThrow("Timeline ('enable' option) not supported with filter 'extractplanes'");
 expect(()=>parseExtractplanesOptions('0')).toThrow('selects no output plane');expect(()=>parseExtractplanesOptions('threads=2')).toThrow('generic option threads is not implemented');
 const op=videoOperator('extractplanes')!;expect(op.parse!({name:'extractplanes',options:'u+v'})).toMatchObject({inputs:1,outputs:2});expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(op.refusesCommands).toBe(true);
});
it('chooses the depth-matched gray output list from the offered formats, waiting while they disagree',()=>{
 expect(extractplanesOutputFormats(['yuv420p'])).toEqual(['gray']);expect(extractplanesOutputFormats(['yuv420p10le','gray10le','gbrp10le'])).toEqual(['gray10le']);
 expect(extractplanesOutputFormats(['yuv420p16le'])).toEqual(['gray16le']);expect(extractplanesOutputFormats(['yuv420p12le'])).toEqual(['gray12le']);expect(extractplanesOutputFormats(['gbrpf32le'])).toEqual(['grayf32le']);
 expect(extractplanesOutputFormats(['nv12','yuv420p'])).toEqual(['gray']);expect(extractplanesOutputFormats(['yuv420p','yuv420p10le'])).toBeUndefined();expect(extractplanesOutputFormats([])).toBeUndefined();
 expect(()=>extractplanesOutputFormats(['gray16be'])).toThrow('big-endian gray16be first is not implemented');expect(extractplanesOutputFormats(['gray16le','gray16be'])).toBeUndefined();
});
it('extracts every available plane like an independent restatement, with subsampled sizes, copied properties and alpha range',()=>{
 let checked=0;
 for(const format of Object.keys(layouts))for(const [width,height]of [[7,5],[8,6],[1,1]] as const)for(const letter of ['y','u','v','r','g','b','a']){
  if(layouts[format]!.index[letter]===undefined)continue;
  const input=frame(format,width,height,width+format.length),step=parseExtractplanesOptions(letter),out=extractplanesVideoFrame(input,step,0,{maxFrameBytes:1<<20}),expected=naive(input,letter);
  expect([out.width,out.height],`${format}/${letter}`).toEqual([expected.width,expected.height]);expect(out.pixelFormat).toBe(layouts[format]!.size===2?format.includes('16')?'gray16le':'gray10le':'gray');
  expect(tight(out),`${format}/${width}x${height}/${letter}`).toEqual(expected.data);expect(out.pts).toEqual(input.pts);expect(out.metadata.interlaced).toBe(false);
  // extract_plane sets AVCOL_RANGE_JPEG when the remapped index is 3: the alpha plane, or abgr's and 0bgr's packed red byte.
  expect(out.metadata.colorRange,`${format}/${letter}`).toBe(expected.alpha?2:undefined);checked++;
 }
 expect(checked).toBe(3*(3+3+3+4+1+3+3+3+4+4+4+4+3+3+1+3+3+1));
 // Several pads: each pad reads its own plane from the same input frame.
 const input=frame('yuva420p',9,7),step=parseExtractplanesOptions('a+u'),op=videoOperator('extractplanes')!;
 expect([0,1].map(pad=>tight(op.padFrame!(input,step,pad,{maxFrameBytes:1<<20})))).toEqual([naive(input,'u').data,naive(input,'a').data]);
 expect([0,1].map(pad=>op.padGeometry!(step,[{format:'yuva420p',width:9,height:7}],pad))).toEqual([{width:5,height:4},{width:9,height:7}]);
});
it('refuses unavailable planes like config_input and the inputs without a kernel here explicitly',()=>{
 expect(()=>extractplanesLayout('yuv420p',parseExtractplanesOptions('a'))).toThrow(VideoFilterInitError);expect(()=>extractplanesLayout('gray',parseExtractplanesOptions('u'))).toThrow('Requested planes not available.');
 expect(()=>extractplanesLayout('rgb24',parseExtractplanesOptions('y'))).toThrow('Requested planes not available.');expect(()=>extractplanesLayout('rgb0',parseExtractplanesOptions('a'))).toThrow('Requested planes not available.');
 expect(()=>extractplanesLayout('ya8',parseExtractplanesOptions('a'))).toThrow('alpha plane of a ya8 input is not implemented');expect(()=>extractplanesLayout('gbrap',parseExtractplanesOptions('r'))).toThrow('extractplanes input gbrap is not implemented');
 expect(extractplanesLayout('abgr',parseExtractplanesOptions('r+a')).map).toEqual([3,0]);expect(extractplanesLayout('gbrp',parseExtractplanesOptions('r+g+b')).map).toEqual([2,0,1]);
 expect(()=>compileVideoFilterChain('extractplanes=y+u')).toThrow("Simple filtergraph '(null)' was expected to have exactly 1 input and 1 output. However, it had 1 input(s) and 2 output(s).");
 expect(()=>compileVideoFilterChain('scale=w=4:h=4,extractplanes=y').plan('yuv420p',8,8,{arithmetic:'scalar'})).toThrow('The following filters could not choose their formats: Parsed_extractplanes_1');
 expect(compileVideoFilterChain('extractplanes=u').plan('yuv422p',9,7,{arithmetic:'scalar'})).toMatchObject({pixelFormat:'gray',width:5,height:7});
});
it('parses mergeplanes options like init: legacy hex mapping, per-plane options, format checks and input counts',()=>{
 const parse=(args:string|null)=>{const step=parseMergeplanesOptions(args);return [step.format,step.map.map(entry=>`${entry.input}${entry.plane}`).join(' '),step.inputs];};
 expect(parse(null)).toEqual(['yuva444p','00 00 00 00',1]);expect(parse('0x001020:yuv420p')).toEqual(['yuv420p','00 10 20',3]);expect(parse('0x00010210:yuva420p')).toEqual(['yuva420p','00 01 02 10',2]);
 expect(parse('format=gbrp:map1s=1:map2s=3:map2p=2')).toEqual(['gbrp','00 10 32',4]);expect(parse('mapping=0x001020:format=yuv444p:map0s=2')).toEqual(['yuv444p','00 10 20',3]);
 expect(parse('mapping=4128:format=yuv444p')).toEqual(['yuv444p','00 10 20',3]);expect(parse('0x11:nv12')).toEqual(['nv12','00 11',2]);expect(parse('format=yuv420p:map2s=1')).toEqual(['yuv420p','00 00 10',2]);
 expect(()=>parseMergeplanesOptions('format=gray')).toThrow('Only planar formats with more than one component are supported.');expect(()=>parseMergeplanesOptions('format=rgb24')).toThrow('Only planar formats with more than one component are supported.');
 expect(()=>parseMergeplanesOptions('0x00000004:yuv444p')).toThrow('Mapping with out of range input and/or plane number.');expect(()=>parseMergeplanesOptions('map0s=4')).toThrow("Error applying option 'map0s' to filter 'mergeplanes': Result too large");
 expect(()=>parseMergeplanesOptions('mapping=0x40000000')).toThrow('Result too large');expect(()=>parseMergeplanesOptions('format=foo')).toThrow('Unable to parse "format" option value "foo" as pixel format');
 expect(()=>parseMergeplanesOptions('format=5')).toThrow('numeric or none format values');expect(()=>parseMergeplanesOptions('format=none')).toThrow('numeric or none format values');
 expect(()=>parseMergeplanesOptions('enable=1')).toThrow("Timeline ('enable' option) not supported with filter 'mergeplanes'");expect(()=>parseMergeplanesOptions('baz=1')).toThrow('Option not found');
 expect(videoOperator('mergeplanes')!.parse!({name:'mergeplanes',options:'0x001020:yuv420p'})).toMatchObject({inputs:3,outputs:1});
});
it('lists the shared input formats and checks plane count, depth and sizes in config_output order',()=>{
 expect(mergeplanesInputFormats('yuv444p')).toEqual('yuv420p yuv422p yuv444p yuv410p yuv411p gray pal8 yuvj420p yuvj422p yuvj444p yuv440p yuvj440p yuva420p gbrp yuva422p yuva444p gbrap yuvj411p'.split(' '));
 expect(['nv12','p010le','yuv420p','gray','rgba','gbrap'].map(mergeplanesPlaneCount)).toEqual([2,2,3,1,1,4]);
 const step=parseMergeplanesOptions('0x001020:yuv420p'),gray=(width:number,height:number)=>({format:'gray',width,height});
 expect(mergeplanesGeometry(step,[gray(9,7),gray(5,4),gray(5,4)])).toEqual({width:9,height:7});
 expect(()=>mergeplanesGeometry(step,[gray(9,7),gray(4,4),gray(5,4)])).toThrow('output plane 1 width 5 does not match input 1 plane 0 width 4');
 expect(()=>mergeplanesGeometry(step,[gray(9,7),gray(5,4),gray(5,3)])).toThrow('output plane 2 height 4 does not match input 2 plane 0 height 3');
 expect(()=>mergeplanesGeometry(parseMergeplanesOptions('0x001120:yuv420p'),[gray(9,7),gray(5,4),gray(5,4)])).toThrow('input 1 does not have 1 plane');
 expect(()=>mergeplanesGeometry(step,[{...gray(9,7),sampleAspectRatio:{num:2n,den:1n}},{...gray(5,4),sampleAspectRatio:{num:3n,den:1n}},gray(5,4)])).toThrow('input #1 link in1 SAR 3:1 does not match output link default SAR 2:1');
 expect(()=>mergeplanesGeometry(parseMergeplanesOptions('0x001020:yuv444p'),[gray(8,8),{format:'gray16le',width:8,height:8},gray(8,8)])).toThrow('output plane 1 depth 8 does not match input 1 plane 0 depth 16');
 expect(()=>mergeplanesGeometry(parseMergeplanesOptions('0x0010:nv12'),[gray(8,6),gray(4,3)])).toThrow('output format nv12 is not implemented');
});
it('merges planes like an independent restatement, keeping only the pts and input 0 aspect',()=>{
 for(const [args,inputs]of [['0x001020:yuv420p',[frame('gray',9,7,1),frame('gray',5,4,2),frame('gray',5,4,3)]],['0x00010210:yuva420p',[frame('yuv420p',9,7,4),frame('gray',9,7,5)]],['0x000201:yuv420p',[frame('yuv420p',6,4,6)]],['0x102000:gbrp',[frame('gray',5,3,7),frame('gray',5,3,8),frame('gray',5,3,9)]]] as const){
  const step=parseMergeplanesOptions(args),first={...inputs[0]!,metadata:{...inputs[0]!.metadata,sampleAspectRatio:{num:4n,den:3n},colorRange:2}},frames=[first,...inputs.slice(1)];
  const out=mergeplanesVideoFrame(frames,step,{maxFrameBytes:1<<20}),layout=pixelLayout(step.format,first.width,first.height),expected=new Uint8Array(layout.bytes);
  for(const [i,plane]of layout.planes.entries()){const source=frames[step.map[i]!.input]!,p=step.map[i]!.plane;for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)expected[plane.offset+y*plane.rowBytes+x]=source.planes[p]![y*source.linesizes[p]!+x]!;}
  expect(tight(out),args).toEqual(expected);expect(out.pts).toEqual(first.pts);expect(out.metadata).toEqual({sampleAspectRatio:{num:4n,den:3n}});
 }
 expect(()=>mergeplanesVideoFrame([frame('gray',4,4),null],parseMergeplanesOptions('map1s=1:format=yuv444p'),{maxFrameBytes:1<<20})).toThrow('requires a frame from every input');
});
it('plans extractplanes pads and mergeplanes on the graph path and round-trips planes unchanged',()=>{
 const input=frame('yuv420p',9,7,11),plan=compileVideoFilterGraph('[in]extractplanes=y+u+v[y][u][v];[y][u][v]mergeplanes=0x001020:yuv420p[out]').plan({format:'yuv420p',width:9,height:7},[null],{arithmetic:'scalar'});
 const [out]=plan.apply(input,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<22});expect(tight(out!)).toEqual(tight(input));
 const split=compileVideoFilterGraph('[in]extractplanes=u+v[a][b]').plan({format:'yuv422p',width:9,height:7},[null,null],{arithmetic:'scalar'});
 expect(split.negotiated.sinks).toEqual([{format:'gray',width:5,height:7},{format:'gray',width:5,height:7}]);
});
