import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,compileMultiInputVideoFilterGraph,videoOperator,hostAtan2f,hostCosf} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {chromakeyOperator,chromakeyKey,chromakeyPixelFormats,chromakeyVideoFrame,parseChromakeyOptions} from '../../packages/avfilter/src/video-ops/chromakey.js';
import {hsvkeyOperator,hsvkeyHue,hsvkeyPixelFormats,hsvkeyVideoFrame,parseHsvkeyOptions} from '../../packages/avfilter/src/video-ops/hsvkey.js';
import {lumakeyOperator,lumakeyKeys,lumakeyPixelFormats,lumakeyVideoFrame,parseLumakeyOptions} from '../../packages/avfilter/src/video-ops/lumakey.js';
import {despillOperator,despillPixelFormats,despillVideoFrame,parseDespillOptions} from '../../packages/avfilter/src/video-ops/despill.js';
import {alphamergeOperator,alphamergeJoinSync,alphamergeVideoFrames,parseAlphamergeOptions} from '../../packages/avfilter/src/video-ops/alphamerge.js';
import {alphaextractOperator,alphaextractPixelFormats,alphaextractVideoFrame,parseAlphaextractOptions,validateAlphaextractFormat} from '../../packages/avfilter/src/video-ops/alphaextract.js';
const f=Math.fround;
/** A frame with padded strides and deterministic bytes in every plane. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);let value=seed*977+index*131;for(let i=0;i<data.length;i++){value=(Math.imul(value,1103515245)+12345)>>>0;data[i]=i%5===0?(i*29)&255:value>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const sample=(input:VideoFrameData,plane:number,x:number,y:number)=>input.planes[plane]![y*input.linesizes[plane]!+x]!;
const tight=(input:VideoFrameData)=>{const layout=pixelLayout(input.pixelFormat,input.width,input.height);return layout.planes.map((plane,index)=>Array.from({length:plane.height*plane.rowBytes},(_,i)=>sample(input,index,i%plane.rowBytes,Math.floor(i/plane.rowBytes))));};
/** fmaf restated with the BigInt single-rounding fused multiply-add of swresample. */
const fma32=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24);
it('parses the keying options like native: defaults, positionals, expressions, constants and refusals',()=>{
 expect(parseChromakeyOptions(null)).toEqual({name:'chromakey',color:[0,0,0,255],similarity:f(0.01),blend:0,yuv:false});
 expect(parseChromakeyOptions('green:0.2:0.1:1')).toEqual({name:'chromakey',color:[0,128,0,255],similarity:f(0.2),blend:f(0.1),yuv:true});
 expect(parseChromakeyOptions('color=#203040@0.5:similarity=min:blend=max/4').similarity).toBe(f(0.00001));expect(parseChromakeyOptions('blend=max/4').blend).toBe(0.25);
 expect(parseHsvkeyOptions(null)).toEqual({name:'hsvkey',hue:0,sat:0,val:0,similarity:f(0.01),blend:0});
 expect(parseHsvkeyOptions('-45:-0.3:0.7:0.4:0.2')).toEqual({name:'hsvkey',hue:-45,sat:f(-0.3),val:f(0.7),similarity:f(0.4),blend:f(0.2)});
 expect(parseLumakeyOptions(null)).toEqual({name:'lumakey',threshold:0,tolerance:0.01,softness:0});expect(parseLumakeyOptions('0.5:0.1:0.2')).toEqual({name:'lumakey',threshold:0.5,tolerance:0.1,softness:0.2});
 expect(parseDespillOptions(null)).toEqual({name:'despill',type:0,mix:f(0.5),expand:0,red:0,green:-1,blue:0,brightness:0,alpha:false});
 expect(parseDespillOptions('blue:0.1:0.9:-5:3:-1:-3:1')).toEqual({name:'despill',type:1,mix:f(0.1),expand:f(0.9),red:-5,green:3,blue:-1,brightness:-3,alpha:true});
 // 'green' is both a type constant and the green scale option: a positional takes the constant, green= the scale.
 expect(parseDespillOptions('type=green:green=2').type).toBe(0);expect(parseDespillOptions('type=green:green=2').green).toBe(2);expect(parseDespillOptions('type=blue').type).toBe(1);
 // enable= is accepted by the activation parser only.
 expect(parseLumakeyOptions('enable=gte(n\\,1)',true).enableExpression).toBe('gte(n,1)');expect(()=>parseLumakeyOptions('enable=1')).toThrow(/timeline expressions are only implemented on the activation/);
 expect(()=>parseHsvkeyOptions('enable=gte(n\\,',true)).toThrow(/Invalid hsvkey enable expression/);
 for(const [parse,options,message]of [[parseChromakeyOptions,'similarity=0','chromakey similarity'],[parseChromakeyOptions,'blend=2','chromakey blend'],[parseChromakeyOptions,'yuv=2','chromakey yuv'],[parseChromakeyOptions,'color=nothing','Invalid chromakey color'],[parseChromakeyOptions,'color=random','Chromakey random colors'],[parseChromakeyOptions,'foo=1','Unsupported chromakey option'],
  [parseHsvkeyOptions,'hue=361','hsvkey hue'],[parseHsvkeyOptions,'sat=2','hsvkey sat'],[parseHsvkeyOptions,'val=-1.1','hsvkey val'],[parseHsvkeyOptions,'similarity=0','hsvkey similarity'],[parseHsvkeyOptions,'bar=1','Unsupported hsvkey option'],
  [parseLumakeyOptions,'threshold=1.1','lumakey threshold'],[parseLumakeyOptions,'tolerance=-0.1','lumakey tolerance'],[parseLumakeyOptions,'softness=abc','lumakey softness'],
  [parseDespillOptions,'type=2','despill type'],[parseDespillOptions,'mix=1.5','despill mix'],[parseDespillOptions,'red=101','despill red'],[parseDespillOptions,'brightness=-11','despill brightness'],[parseDespillOptions,'alpha=2','despill alpha'],[parseDespillOptions,'bogus=1','Unsupported despill option']] as const)
  expect(()=>(parse as (options:string|null)=>unknown)(options),options).toThrow(message);
});
it('declares the native format lists, the timeline and command flags and the paths of every operator',()=>{
 expect(chromakeyPixelFormats).toEqual('yuva420p yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le'.split(' '));expect(hsvkeyPixelFormats).toEqual(chromakeyPixelFormats);
 expect(lumakeyPixelFormats).toEqual('yuva444p yuva422p yuva420p yuva444p9le yuva422p9le yuva420p9le yuva444p10le yuva422p10le yuva420p10le yuva444p12le yuva422p12le yuva444p16le yuva422p16le yuva420p16le'.split(' '));expect(despillPixelFormats).toEqual(['argb','rgba','abgr','bgra']);
 expect(alphaextractPixelFormats.slice(0,28).join(' ')).toBe('yuv410p yuv411p yuv440p yuv420p yuva420p yuv422p yuva422p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv444p yuva444p gray ya8 rgb24 bgr24 rgba bgra argb abgr rgb0 bgr0 0rgb 0bgr gbrp gbrap');expect(alphaextractPixelFormats).toHaveLength(28+47+5);
 expect(alphaextractOperator.outputFormats!({name:'alphaextract'})).toEqual(['gray']);expect(alphamergeOperator.inputFormats!(parseAlphamergeOptions(null),1)).toEqual(['gray']);expect(alphamergeOperator.inputFormats!(parseAlphamergeOptions(null),0)).toBeUndefined();
 for(const op of [chromakeyOperator,hsvkeyOperator,lumakeyOperator,despillOperator]){expect(videoOperator(op.name)).toBe(op);expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(op.timeline).toBe(true);expect(op.refusesCommands).toBe(true);expect(op.role).toBe('frame');}
 expect(alphaextractOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(alphaextractOperator.timeline).toBeUndefined();expect(alphaextractOperator.refusesCommands).toBe(true);
 expect(alphamergeOperator.paths).toEqual(['graph','stream','actor','timed']);expect(alphamergeOperator.role).toBe('join');expect(alphamergeOperator.refusesCommands).toBe(true);
});
/** Independent restatement of do_chromakey_slice: the nine window slots are memset to the key per slice and keep their last
 * in-frame value at the edges; the mean of sqrt((du^2+dv^2)/(255*255*2)) against the similarity or the blend ramp. */
const naiveChromakey=(input:VideoFrameData,step:ReturnType<typeof parseChromakeyOptions>,threads:number)=>{
 const out=tight(input),[r,g,b]=step.color,lrint=(x:number)=>Math.round(x*1024),key=step.yuv?[step.color[1],step.color[2]]:[Math.floor((-lrint(0.16874)*r-lrint(0.33126)*g+lrint(0.5)*b+511)/1024)+128,Math.floor((lrint(0.5)*r-lrint(0.41869)*g-lrint(0.08131)*b+511)/1024)+128];
 const jobs=Math.min(input.height,threads),slots=[new Array<number>(9),new Array<number>(9)];
 for(let job=0;job<jobs;job++){
  slots[0]!.fill(key[0]!);slots[1]!.fill(key[1]!);
  for(let y=Math.floor(input.height*job/jobs);y<Math.floor(input.height*(job+1)/jobs);y++)for(let x=0;x<input.width;x++){
   for(let i=0;i<9;i++){const px=x+i%3-1,py=y+Math.floor(i/3)-1;if(px>=0&&py>=0&&px<input.width&&py<input.height){slots[0]![i]=sample(input,1,px>>1,py>>1);slots[1]![i]=sample(input,2,px>>1,py>>1);}}
   let diff=0;for(let i=0;i<9;i++)diff+=Math.sqrt(((slots[0]![i]!-key[0]!)**2+(slots[1]![i]!-key[1]!)**2)/(255*255*2));diff/=9;
   out[3]![y*input.width+x]=step.blend>0.0001?Math.floor(Math.min(1,Math.max(0,(diff-step.similarity)/step.blend))*255):diff>step.similarity?255:0;
  }
 }
 return out;
};
it('runs chromakey like an independent restatement for every slice count, including the RGB_TO_U/V key',()=>{
 expect(chromakeyKey(parseChromakeyOptions('green'))).toEqual([86,74]);expect(chromakeyKey(parseChromakeyOptions('blue'))).toEqual([255,107]);expect(chromakeyKey(parseChromakeyOptions('white'))).toEqual([128,128]);expect(chromakeyKey(parseChromakeyOptions('0x102030:yuv=1'))).toEqual([32,48]);
 for(const options of ['','green:0.2:0.1','0x70a030:0.05:0.3:1','color=white:similarity=1:blend=1','color=red:similarity=0.3'])for(const [width,height]of [[7,5],[9,13],[2,2],[1,3]] as const)for(const threads of [1,2,3,16]){
  const step=parseChromakeyOptions(options),input=frame('yuva420p',width,height,width*height),actual=chromakeyVideoFrame(input,step,{maxFrameBytes:1<<20,filterThreads:threads});
  expect(actual.planes.map(plane=>[...plane]),`${options}/${width}x${height}/${threads}`).toEqual(naiveChromakey(input,step,threads));expect(actual.pts).toEqual(input.pts);
 }
});
/** Independent restatement of do_hsvkey_pixel's float32 evaluation with the BigInt fused multiply-add and the host libm ports. */
const naiveHsvkey=(input:VideoFrameData,step:ReturnType<typeof parseHsvkeyOptions>)=>{
 const out=tight(input),half=f(127.5),scale=f(1/255),hueKey=f((step.hue>0?1:-1)*Math.PI*(f(526-Math.abs(step.hue))%360)/180);
 for(let y=0;y<input.height;y++)for(let x=0;x<input.width;x++){
  const Y=sample(input,0,x,y),uf=f(sample(input,1,x>>1,y>>1)-half),vf=f(sample(input,2,x>>1,y>>1)-half);
  const hue=hueKey<0?-hueKey:f(hostAtan2f(uf,vf)+Math.PI),sat=step.sat<0?-step.sat:f(Math.sqrt(f(fma32(uf,uf,f(vf*vf))/f(f(half*half)*2)))),val=step.val<0?-step.val:f(scale*Y);
  const k=f(f(step.sat*step.sat)*f(step.val*step.val)),first=fma32(f(sat*sat),f(val*val),k),product=f(f(f(f(2*sat)*val)*Math.abs(step.sat))*Math.abs(step.val));
  const inner=fma32(-product,hostCosf(f(Math.abs(hueKey)-hue)),first),d=f(val-Math.abs(step.val)),sum=fma32(d,d,inner),diff=f(Math.sqrt(Math.max(sum,0)));
  out[3]![y*input.width+x]=diff<step.similarity?0:step.blend>1.1754943508222875e-38?Math.trunc(f(Math.min(1,Math.max(0,f(f(diff-step.similarity)/step.blend)))*255)):255;
 }
 return out;
};
it('runs hsvkey like an independent float32 restatement and derives the key hue as native filter_frame does',()=>{
 expect(hsvkeyHue(0)).toBe(f(-Math.PI*166/180));expect(hsvkeyHue(120)).toBe(f(Math.PI*46/180));expect(hsvkeyHue(-45)).toBe(f(-Math.PI*121/180));expect(hsvkeyHue(360)).toBe(f(Math.PI*166/180));
 for(const options of ['','hue=120:sat=0.5:val=0.5:similarity=0.2:blend=0.1','-45:-0.3:0.7:0.4','200:0.3:-0.6:0.3:0.5','hue=1:sat=1:val=1:similarity=1','hue=359:sat=0.2:val=0.9:similarity=0.05:blend=1'])for(const [width,height]of [[7,5],[16,12]] as const){
  const step=parseHsvkeyOptions(options),input=frame('yuva420p',width,height,width+height);
  expect(hsvkeyVideoFrame(input,step,{maxFrameBytes:1<<20}).planes.map(plane=>[...plane]),`${options}/${width}x${height}`).toEqual(naiveHsvkey(input,step));
 }
});
it('runs lumakey like an independent restatement with the clipped keys and integer softness ramps',()=>{
 expect(lumakeyKeys(parseLumakeyOptions('0.5:0.1:0.2'))).toEqual({white:153,black:102,so:51});expect(lumakeyKeys(parseLumakeyOptions('1:0.3:1'))).toEqual({white:255,black:178,so:255});expect(lumakeyKeys(parseLumakeyOptions('0:0.01'))).toEqual({white:2,black:0,so:0});
 for(const options of ['','0.5:0.1:0.2','threshold=1:tolerance=0.3:softness=0.1','0.2:0:0.5','softness=1'])for(const [width,height]of [[7,5],[4,6]] as const){
  const step=parseLumakeyOptions(options),input=frame('yuva420p',width,height,3),out=tight(input),w=Math.min(255,Math.max(0,Math.trunc((step.threshold+step.tolerance)*255))),b=Math.min(255,Math.max(0,Math.trunc((step.threshold-step.tolerance)*255))),so=Math.trunc(step.softness*255);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const l=sample(input,0,x,y);if(l>=b&&l<=w)out[3]![y*width+x]=0;else if(l>b-so&&l<w+so)out[3]![y*width+x]=l<b?255-Math.trunc((l-b+so)*255/so):Math.trunc((l-w)*255/so);}
  expect(lumakeyVideoFrame(input,step,{maxFrameBytes:1<<20}).planes.map(plane=>[...plane]),options).toEqual(out);
 }
});
it('runs despill like an independent float32 restatement on the four packed layouts',()=>{
 const maps:Readonly<Record<string,readonly number[]>>={argb:[1,2,3,0],rgba:[0,1,2,3],abgr:[3,2,1,0],bgra:[2,1,0,3]};
 for(const options of ['','type=blue:mix=0.2:expand=0.3:alpha=1','green:0.7:0.1:0.5:-2:0.3:0.2:1','type=1:red=100:green=-100:blue=100:brightness=10','mix=0:green=-1.5:brightness=-10:alpha=1'])for(const format of despillPixelFormats){
  const step=parseDespillOptions(options),input=frame(format,5,3,9),out=tight(input)[0]!,[ro,go,bo,ao]=maps[format]!,factor=f(f(1-step.mix)*f(1-step.expand)),clip=(v:number)=>Math.max(0,Math.min(255,Math.trunc(v)));
  for(let y=0;y<3;y++)for(let x=0;x<5;x++){
   const at=y*20+x*4,red=f(sample(input,0,x*4+ro!,y)/255),green=f(sample(input,0,x*4+go!,y)/255),blue=f(sample(input,0,x*4+bo!,y)/255);
   const spill=Math.max(0,f((step.type?blue:green)-fma32(red,step.mix,f((step.type?green:blue)*factor))));
   const channel=(value:number,scale:number)=>{const v=fma32(step.brightness,spill,fma32(spill,scale,value));return v>0?clip(f(v*255)):0;};
   out[at+ro!]=channel(red,step.red);out[at+go!]=channel(green,step.green);out[at+bo!]=channel(blue,step.blue);if(step.alpha)out[at+ao!]=clip(f(f(1-spill)*255));
  }
  expect([...despillVideoFrame(input,step,{maxFrameBytes:1<<20}).planes[0]!],`${options}/${format}`).toEqual(out);
 }
});
it('extracts and merges alpha planes like an independent restatement, with the framesync profiles of the options',()=>{
 for(const [format,offset]of [['rgba',3],['bgra',3],['argb',0],['abgr',0]] as const){
  const input=frame(format,5,3,4),actual=alphaextractVideoFrame(input,{maxFrameBytes:1<<16});
  expect(actual.pixelFormat).toBe('gray');expect(actual.metadata.colorRange).toBe(2);expect([...actual.planes[0]!]).toEqual(Array.from({length:15},(_,i)=>sample(input,0,(i%5)*4+offset,Math.floor(i/5))));
  const key=frame('gray',5,3,8),merged=alphamergeVideoFrames(input,key,{maxFrameBytes:1<<16}),expected=tight(input)[0]!;for(let i=0;i<15;i++)expected[i*4+offset]=sample(key,0,i%5,Math.floor(i/5));
  expect([...merged.planes[0]!]).toEqual(expected);expect([...alphamergeVideoFrames(input,null,{maxFrameBytes:1<<16}).planes[0]!]).toEqual(tight(input)[0]);
 }
 const yuva=frame('yuva420p',6,4,5),key=frame('gray',6,4,6);expect([...alphaextractVideoFrame(yuva,{maxFrameBytes:1<<16}).planes[0]!]).toEqual(tight(yuva)[3]);
 expect(alphamergeVideoFrames(yuva,key,{maxFrameBytes:1<<16}).planes.map(plane=>[...plane])).toEqual([...tight(yuva).slice(0,3),tight(key)[0]]);
 for(const format of ['yuv420p','rgb24','gray','gbrp','yuv444p','ya8','gbrap','yuva444p'])if(format==='ya8')expect(()=>validateAlphaextractFormat(format)).toThrow('alphaextract input ya8 is not implemented');else if(['gbrap','yuva444p'].includes(format))expect(()=>validateAlphaextractFormat(format)).not.toThrow();else expect(()=>validateAlphaextractFormat(format),format).toThrow('Requested planes not available.');
 expect(parseAlphamergeOptions(null)).toEqual({name:'alphamerge',eofAction:'repeat',shortest:false,repeatlast:true});
 expect(alphamergeJoinSync(parseAlphamergeOptions(null)).inputs).toEqual([{sync:2,before:'stop',after:'infinity'},{sync:1,before:'null',after:'infinity'}]);
 expect(alphamergeJoinSync(parseAlphamergeOptions('shortest=1')).inputs).toEqual([{sync:2,before:'stop',after:'stop'},{sync:1,before:'null',after:'stop'}]);
 expect(alphamergeJoinSync(parseAlphamergeOptions('eof_action=pass')).inputs).toEqual([{sync:2,before:'stop',after:'infinity'},{sync:0,before:'null',after:'null'}]);
 // ff_framesync_configure turns repeatlast=0 into eof_action=pass before it reads endall, so endall is lost.
 expect(alphamergeJoinSync(parseAlphamergeOptions('repeatlast=0:eof_action=endall')).inputs).toEqual([{sync:2,before:'stop',after:'infinity'},{sync:0,before:'null',after:'null'}]);
 expect(alphamergeJoinSync(parseAlphamergeOptions(null)).clock).toBe('first');
 for(const [options,message]of [['foo',"No option name near 'foo'"],['x=1','Option not found'],['enable=1','timeline (enable) is not implemented'],['ts_sync_mode=nearest','ts_sync_mode=nearest is not implemented'],['eof_action=7','Result too large'],['shortest=maybe','as boolean'],['threads=2','generic option threads']] as const)expect(()=>parseAlphamergeOptions(options),options).toThrow(message);
 for(const [options,message]of [['foo',"No option name near 'foo'"],['planes=1','Option not found'],['enable=1',"Timeline ('enable' option) not supported"],['threads=2','generic option threads']] as const)expect(()=>parseAlphaextractOptions(options),options).toThrow(message);
 expect(()=>alphamergeOperator.geometry!(parseAlphamergeOptions(null),[{format:'rgba',width:6,height:4},{format:'gray',width:4,height:4}])).toThrow('Input frame sizes do not match (6x4 vs 4x4).');
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const cases:readonly (readonly [string,(input:VideoFrameData,options:{maxFrameBytes:number;signal?:AbortSignal})=>VideoFrameData,readonly string[]])[]=[
  ['chromakey',(input,options)=>chromakeyVideoFrame(input,parseChromakeyOptions(null),options),['yuva420p','yuv420p','yuva444p','rgba']],
  ['hsvkey',(input,options)=>hsvkeyVideoFrame(input,parseHsvkeyOptions(null),options),['yuva420p','yuv420p','yuva422p','gray']],
  ['lumakey',(input,options)=>lumakeyVideoFrame(input,parseLumakeyOptions(null),options),['yuva420p','yuv444p','nv12','rgba']],
  ['despill',(input,options)=>despillVideoFrame(input,parseDespillOptions(null),options),['rgba','rgb24','gbrp','yuva420p']],
  ['alphaextract',(input,options)=>alphaextractVideoFrame(input,options),['rgba','rgb24','yuv420p','gray']],
 ];
 for(const [name,run,[good,...bad]]of cases){
  for(const format of bad)expect(()=>run(frame(format,4,4),{maxFrameBytes:1<<16}),`${name}/${format}`).toThrow(/not supported|Unsupported video pixel format/);
  const input=frame(good!,4,4);
  expect(()=>run(input,{maxFrameBytes:5}),name).toThrow('allocation limit');expect(()=>run({...input,planes:[]},{maxFrameBytes:1<<16}),name).toThrow('plane count');
  expect(()=>run({...input,linesizes:input.linesizes.map(()=>1)},{maxFrameBytes:1<<16}),name).toThrow('stride or storage');
  expect(()=>run({...input,pts:{value:0n,timeBase:{num:0n,den:1n}}},{maxFrameBytes:1<<16}),name).toThrow('time base');
  const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>run(input,{maxFrameBytes:1<<16,signal:controller.signal}),name).toThrow('stop');
 }
 const yuva=frame('yuva420p',4,4);
 expect(()=>chromakeyVideoFrame(yuva,{...parseChromakeyOptions(null),similarity:0},{maxFrameBytes:1<<16})).toThrow('Invalid chromakey settings');
 expect(()=>hsvkeyVideoFrame(yuva,{...parseHsvkeyOptions(null),hue:400},{maxFrameBytes:1<<16})).toThrow('Invalid hsvkey settings');
 // The x86_64 profile stands for a reference linking glibc's atan2f/cosf, which this port does not reproduce.
 expect(()=>hsvkeyVideoFrame(yuva,parseHsvkeyOptions(null),{maxFrameBytes:1<<16,arithmetic:'x86_64'})).toThrow('implemented for the darwin-arm64 profile only');
 expect(()=>lumakeyVideoFrame(yuva,{...parseLumakeyOptions(null),softness:2},{maxFrameBytes:1<<16})).toThrow('Invalid lumakey settings');
 expect(()=>despillVideoFrame(frame('rgba',4,4),{...parseDespillOptions(null),mix:0.1},{maxFrameBytes:1<<16})).toThrow('Invalid despill settings');
 expect(()=>alphamergeVideoFrames(frame('rgba',4,4),frame('gray',3,4),{maxFrameBytes:1<<16})).toThrow('differs from the configured link');
 expect(()=>alphamergeVideoFrames(frame('rgba',4,4),frame('rgba',4,4),{maxFrameBytes:1<<16})).toThrow(/not supported/);
});
it('plans the operators on every path, changes the format through alphaextract and refuses runtime commands',async()=>{
 expect(compileVideoFilterChain('chromakey,hflip').plan('yuv420p',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuva420p'],['chromakey','yuva420p'],['hflip','yuva420p']]);
 expect(compileVideoFilterChain('despill').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','argb'],['despill','argb']]);
 expect(compileVideoFilterChain('alphaextract,hflip').plan('rgba',8,8).stages.map(stage=>[stage.operation??'scale',stage.inputPixelFormat,stage.pixelFormat])).toEqual([['alphaextract','rgba','gray'],['hflip','gray','gray']]);
 expect(compileVideoFilterChain('format=yuva420p,alphaextract').plan('yuv420p',8,8).pixelFormat).toBe('gray');
 expect(()=>compileVideoFilterChain('alphaextract').plan('yuv420p',8,8)).toThrow('Requested planes not available.');
 expect(()=>compileVideoFilterChain('lumakey').plan('rgba',8,8)).toThrow('negotiates yuva444p, which is not implemented');
 expect(compileVideoFilterGraph('[0:v]alphaextract[o]').plan({format:'argb',width:8,height:8},[null]).negotiated.sinks[0]!.format).toBe('gray');
 const merge=compileMultiInputVideoFilterGraph('[0:v][1:v]alphamerge[o]').plan([{format:'yuv420p',width:8,height:8},{format:'rgb24',width:8,height:8}],[null]).negotiated.nodes[0]!;expect(merge.inputs.map(input=>input.format)).toEqual(['yuva420p','gray']);
 expect(()=>compileVideoFilterChain('alphamerge')).toThrow();
 // hsvkey runs under the darwin-arm64 profile only: the linux-x64 one is refused when the actors plan, as on the scoped paths.
 const geometry={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuva420p',width:8,height:8}};
 expect(()=>createFrameActors('hsvkey=hue=120',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[geometry]})).toThrow('implemented for the darwin-arm64 profile only');
 expect(()=>compileVideoFilterChain('hsvkey').plan('yuva420p',8,8,{arithmetic:'x86_64'})).toThrow('implemented for the darwin-arm64 profile only');
 expect(()=>compileVideoFilterGraph('[0:v]hsvkey[o]').plan({format:'yuva420p',width:8,height:8},[null],{arithmetic:'x86_64'})).toThrow('implemented for the darwin-arm64 profile only');
 expect(()=>hsvkeyOperator.validate!('yuva420p',parseHsvkeyOptions(null),{numericProfile:'linux-x64'})).toThrow('implemented for the darwin-arm64 profile only');
 expect(()=>hsvkeyOperator.validate!('yuva420p',parseHsvkeyOptions(null),{numericProfile:'darwin-arm64'})).not.toThrow();
 // ya8 has frame storage and alpha but no extraction port (native reads past each two-byte pixel): refused at plan time.
 expect(()=>validateAlphaextractFormat('ya8')).toThrow('alphaextract input ya8 is not implemented');
 expect(()=>compileVideoFilterChain('alphaextract').plan('ya8',8,8)).toThrow('alphaextract input ya8 is not implemented');
 for(const format of ['rgba','bgra','argb','abgr','yuva420p','gbrap','yuva444p','rgba64le'])expect(()=>validateAlphaextractFormat(format),format).not.toThrow();
 const actors=createFrameActors('hsvkey=hue=120',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuva420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['hue','10'],['sat','0.2'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('hsvkey',command,argument),command).toThrow('hsvkey runtime commands are not implemented');
  const source=frame('yuva420p',8,8,2);actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect([...result.event!.frame.planes[3]!]).toEqual([...hsvkeyVideoFrame(source,parseHsvkeyOptions('hue=120'),{maxFrameBytes:1<<16}).planes[3]!]);}finally{actors.dispose();}
});
