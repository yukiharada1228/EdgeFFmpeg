import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {hueChromaLuts,hueExecutableFormats,hueLumaLut,hueOperator,huePixelFormats,hueSinCos,hueVideoFrame,parseHueOptions} from '../../packages/avfilter/src/video-ops/hue.js';
import type {HueStep} from '../../packages/avfilter/src/video-ops/hue.js';
import {VideoFilterParseError} from '../../packages/avfilter/src/video-ops/descriptor.js';
/** Padded planes with odd strides; noise plus 0/16/128/235/255 runs. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+width*131+height;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%11<2?[0,16,128,235,255][i%5]!:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of vf_hue.c's eight-bit filter_frame, computed per sample without tables: the rotation coefficients
 * rounded half-to-even (Math.round corrected on exact ties), the fixed-point rotation as a floor division, luma as
 * trunc(i + b * 25.5) clipped (NaN gives 0) whenever b is non-zero (NaN included), alpha copied. */
const naive=(input:VideoFrameData,step:HueStep)=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),out=new Uint8Array(layout.bytes);
 const rint=(x:number)=>{if(Number.isNaN(x))return 0;let r=Math.round(x);if(r-x===0.5&&r%2!==0)r-=1;return r;};
 const c=rint(Math.cos(step.hue)*(1<<16)*step.saturation),s=rint(Math.sin(step.hue)*(1<<16)*step.saturation);
 const clamp=(x:number)=>Math.min(255,Math.max(0,x));
 const at=(index:number,x:number,y:number)=>input.planes[index]![y*input.linesizes[index]!+x]!;
 for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){
  const target=plane.offset+y*plane.rowBytes+x,value=at(index,x,y);
  if(index===0){if(step.brightness===0){out[target]=value;continue;}const shifted=value+step.brightness*25.5;out[target]=Number.isNaN(shifted)?0:clamp(Math.trunc(shifted));}
  else if(index===3)out[target]=value;
  else{const u=at(1,x,y)-128,v=at(2,x,y)-128,rotated=index===1?c*u-s*v:s*u+c*v;out[target]=clamp(Math.floor((rotated+32768)/65536)+128);}
 }
 return out;
};
const tight=(output:VideoFrameData)=>{const layout=pixelLayout(output.pixelFormat,output.width,output.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(output.planes[index]!.subarray(y*output.linesizes[index]!,y*output.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
const f=Math.fround;
const failure=(options:string,timeline=false)=>{try{parseHueOptions(options,timeline);}catch(error){return error as VideoFilterParseError;}throw new Error(`${options} parsed`);};
it('parses hue options: defaults, positionals, units, float32 fields, clipping, NaN, the timeline and refusals',()=>{
 expect(parseHueOptions(null)).toEqual({name:'hue',hue:0,saturation:1,brightness:0});expect(Object.isFrozen(parseHueOptions(''))).toBe(true);
 // h is degrees stored as float, converted in double and stored as float again; H is radians stored as float.
 expect(parseHueOptions('h=90').hue).toBe(f(f(90)*Math.PI/180));expect(parseHueOptions('h=33.3').hue).toBe(f(f(33.3)*Math.PI/180));expect(parseHueOptions('H=PI').hue).toBe(f(Math.PI));
 expect(parseHueOptions('-60:1.7:b=2')).toEqual({name:'hue',hue:f(f(-60)*Math.PI/180),saturation:f(1.7),brightness:2});
 expect(parseHueOptions('h=1:h=2').hue).toBe(f(f(2)*Math.PI/180));expect(parseHueOptions('h=sin(1)*100:s=sqrt(2)')).toEqual({name:'hue',hue:f(f(Math.sin(1)*100)*Math.PI/180),saturation:f(Math.SQRT2),brightness:0});
 // An SI prefix is a number, not the n variable.
 expect(parseHueOptions('h=1n').hue).toBe(f(f(1e-9)*Math.PI/180));expect(parseHueOptions('s=2k').saturation).toBe(10);
 // Saturation beyond +-10 is clipped through an int conversion, brightness through av_clipf; NaN is never clipped.
 for(const [options,saturation]of [['s=10',10],['s=10.5',10],['s=12',10],['s=-11.5',-10],['s=-10',-10],['s=2147483520',10],['s=-2147483648',-10]] as const)expect(parseHueOptions(options).saturation,options).toBe(saturation);
 for(const [options,brightness]of [['b=10',10],['b=10.25',10],['b=1e30',10],['b=-1/0',-10],['b=-9.99',f(-9.99)]] as const)expect(parseHueOptions(options).brightness,options).toBe(brightness);
 expect(parseHueOptions('s=0/0').saturation).toBeNaN();expect(parseHueOptions('b=0/0').brightness).toBeNaN();expect(parseHueOptions('h=1/0').hue).toBe(Infinity);expect(parseHueOptions('H=1/0').hue).toBe(Infinity);
 // Native errors: H with h (EINVAL), av_expr_parse failures in b, s, h, H order (EINVAL), unknown options (AVERROR_OPTION_NOT_FOUND).
 for(const [options,message,code]of [['h=1:H=1','H and h options are incompatible',234],['H=1:h=foo','H and h options are incompatible',234],['foo',"expression 'foo' for h",234],['h=',"expression '' for h",234],['s=(:b=)',"expression ')' for b",234],['s=(:h=t',"expression '(' for s",234],['x=1','Option not found',8],['0:1:PI','H and h options are incompatible',234]] as const){
  const error=failure(options);expect(error.message,options).toContain(message);expect(error.exitCode,options).toBe(code);
 }
 // Refusals (exit 1) come after Native's own errors: time-varying variables and functions, platform-dependent saturation, generic options, enable= off the actors.
 for(const [options,message]of [['h=t','per-frame variable \'t\''],['s=n+1','per-frame variable \'n\''],['b=pts','per-frame variable \'pts\''],['H=r','per-frame variable \'r\''],['h=tb','per-frame variable \'tb\''],['h=random(0)',"'random'"],['s=st(0,2)',"'st'"],['s=ld(0)',"'ld'"],['h=time(0)',"'time'"],['b=print(1)',"'print'"],['h=while(0,1)',"'while'"],['s=1e20','int range'],['s=-1/0','int range'],['s=2147483648','int range'],['threads=2','generic option threads'],[`h=${Array(70).fill('1').join('+')}`,"evaluator's bounds"],[`s=${'0'.repeat(300)}1`,"evaluator's bounds"],[`b=${'('.repeat(40)}1${')'.repeat(40)}`,"evaluator's bounds"],[`H=${Array(130).fill('1').join('+')}`,"evaluator's bounds"],[`h=1:enable=${Array(70).fill('1').join('+')}`,'timeline'],['enable=1','timeline']] as const){
  const error=failure(options);expect(error.message,options).toContain(message);expect(error.exitCode,options).toBe(1);
 }
 expect(()=>parseHueOptions('1:2:3:4:5')).toThrow();expect(failure('h=t:H=1').message).toContain('incompatible');expect(failure('h=t:b=(').message).toContain("for b");
 // The activation parser keeps the validated enable expression; a malformed one fails at parse time as avfilter_init_dict does.
 expect(parseHueOptions('h=90:enable=gte(n\\,1)',true)).toEqual({name:'hue',hue:f(f(90)*Math.PI/180),saturation:1,brightness:0,enableExpression:'gte(n,1)'});
 expect(()=>parseHueOptions('enable=gte(n',true)).toThrow('enable');
 // An enable expression beyond the evaluator's bounds is refused on the activation parser too, not reported as Native's error.
 expect(failure(`enable=${Array(70).fill('1').join('+')}`,true).exitCode).toBe(1);expect(failure(`enable=${Array(70).fill('1').join('+')}`,true).message).toContain("evaluator's bounds");
 // An empty or malformed expression is still Native's EINVAL, also past the bounds' length.
 expect(failure('h=').exitCode).toBe(234);
 // The pinned vf_hue.c pix_fmts in declared order; the eight-bit members with frame storage run, the rest are refused at plan time.
 expect(huePixelFormats).toEqual(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuv440p','yuva444p','yuva422p','yuva420p','yuv444p10le','yuv422p10le','yuv420p10le','yuv440p10le','yuva444p10le','yuva422p10le','yuva420p10le']);
 expect([...hueExecutableFormats]).toEqual(['yuv444p','yuv422p','yuv420p','yuva420p']);
 expect(videoOperator('hue')).toBe(hueOperator);expect(hueOperator.formats!(parseHueOptions(null))).toBe(huePixelFormats);
 expect(hueOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(hueOperator.refusesCommands).toBe(true);expect(hueOperator.timeline).toBe(true);expect(hueOperator.geometryCommands).toBeUndefined();
});
it('builds compute_sin_and_cos and the eight-bit luma and chrominance tables like vf_hue.c',()=>{
 const step=(options:string)=>parseHueOptions(options);
 expect(hueSinCos(step(''))).toEqual({sin:0,cos:65536});expect(hueSinCos(step('h=90'))).toEqual({sin:65536,cos:0});expect(hueSinCos(step('h=180:s=-2'))).toEqual({sin:0,cos:131072});
 expect(hueSinCos(step('s=0/0'))).toEqual({sin:0,cos:0});expect(hueSinCos(step('h=1/0'))).toEqual({sin:0,cos:0});
 // lrint ties go to even: cos(0) * 65536 * s lands exactly on k + 0.5.
 for(const [s,cos]of [['65535.5/65536',65536],['65534.5/65536',65534],['-65535.5/65536',-65536],['1.5/65536',2],['2.5/65536',2],['0.5/65536',0]] as const)expect(hueSinCos(step(`s=${s}`)).cos,s).toBe(cos);
 // The tie decides table entries: 32768 and 32769 differ at u = -1 (65536 and 65535 never differ without a sine term).
 for(const [s,cos]of [['32768.5/65536',32768],['16384.5/65536',16384],['-32768.5/65536',-32768]] as const)expect(hueSinCos(step(`s=${s}`)).cos,s).toBe(cos);
 expect(hueChromaLuts(32768,0).u[127*256+5]).toBe(128);expect(hueChromaLuts(32769,0).u[127*256+5]).toBe(127);expect(Buffer.from(hueChromaLuts(65536,0).u)).toEqual(Buffer.from(hueChromaLuts(65535,0).u));
 const identity=hueChromaLuts(65536,0);for(let u=0;u<256;u++)for(let v=0;v<256;v++){expect(identity.u[u*256+v]).toBe(u);expect(identity.v[u*256+v]).toBe(v);}
 const gray=hueChromaLuts(0,0);expect(gray.u.every(value=>value===128)&&gray.v.every(value=>value===128)).toBe(true);
 // A quarter turn maps (u, v) to (-v, u) around 128, rounding half up through + (1 << 15) and clipping at 0 and 255.
 const quarter=hueChromaLuts(0,65536);expect(quarter.u[200*256+10]).toBe(246);expect(quarter.v[200*256+10]).toBe(200);expect(quarter.u[0*256+0]).toBe(255);expect(quarter.v[0]).toBe(0);
 expect([...hueLumaLut(1).subarray(0,4)]).toEqual([25,26,27,28]);expect(hueLumaLut(1)[255]).toBe(255);expect([...hueLumaLut(-0.1).subarray(0,5)]).toEqual([0,0,0,0,1]);
 expect([...hueLumaLut(-10).subarray(254)]).toEqual([0,0]);expect(hueLumaLut(Number.NaN).every(value=>value===0)).toBe(true);
});
it('runs the tables like the independent per-sample restatement on every executable format, size and option set',()=>{
 const options=['','h=90','h=-30:s=0.4','h=45.5:s=2','s=0','s=0:b=-1.3','s=-2.75:h=10','s=12','s=0/0','b=1','b=-0.1','b=0/0','H=PI/3','H=1/0','-60:1.7','150:0.5:b=-2.5','s=65535.5/65536','s=32768.5/65536','s=-16384.5/65536','h=720.25:b=10'];
 let compared=0;
 for(const pixelFormat of hueExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[40,7]] as const)for(const option of options){
  const step=parseHueOptions(option),input=frame(pixelFormat,width,height,width*height+option.length),actual=hueVideoFrame(input,step,{maxFrameBytes:1<<20});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.pts).not.toBe(input.pts);expect([actual.width,actual.height]).toEqual([width,height]);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} hue=${option}`).toEqual(Buffer.from(naive(input,step)));compared++;
 }
 expect(compared).toBe(4*6*options.length);
 // Every (u, v) pair and luma value on one 256x256 yuv444p frame for a sweep of angles.
 const size=256,full:VideoFrameData={width:size,height:size,pixelFormat:'yuv444p',planes:[Uint8Array.from({length:size*size},(_,i)=>(i+(i>>8))&255),Uint8Array.from({length:size*size},(_,i)=>i&255),Uint8Array.from({length:size*size},(_,i)=>i>>8)],linesizes:[size,size,size],pts:null,metadata:{}};
 for(let h=-180;h<=180;h+=45){const step=parseHueOptions(`h=${h}:s=1.3:b=0.5`);expect(Buffer.from(tight(hueVideoFrame(full,step,{maxFrameBytes:1<<18}))),`h=${h}`).toEqual(Buffer.from(naive(full,step)));}
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseHueOptions(null);
 for(const pixelFormat of ['rgb24','rgba','gray','nv12','gbrp','yuv420p10le','yuva444p','yuv410p','yuv411p','yuv440p'])expect(()=>hueVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',5,3);
 expect(()=>hueVideoFrame(src,step,{maxFrameBytes:20})).toThrow('allocation limit');expect(()=>hueVideoFrame(src,step,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 expect(()=>hueVideoFrame({...src,planes:src.planes.slice(1)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>hueVideoFrame({...src,linesizes:[1,3,3]},step,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>hueVideoFrame({...src,planes:[src.planes[0]!.subarray(1),src.planes[1]!,src.planes[2]!]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>hueVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{...step,saturation:11},{...step,brightness:-10.5},{...step,hue:0.1},{...step,saturation:'1'},{...step,name:'huesaturation'}])expect(()=>hueVideoFrame(src,bad as HueStep,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid hue settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>hueVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans hue on every path, refuses formats without frame storage and runtime commands, and honours enable= on the actors',async()=>{
 const plan=compileVideoFilterChain('hue=h=90,hflip').plan('rgb24',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv444p'],['hue','yuv444p'],['hflip','yuv444p']]);expect(plan.stateBytes).toBe(0);
 expect(compileVideoFilterChain('hue').plan('yuv420p',3,3).stages.map(stage=>stage.operation??'scale')).toEqual(['hue']);
 expect(compileVideoFilterGraph('[0:v]hue=s=2[o]').plan({format:'yuva420p',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuva420p');
 for(const source of ['rgba','bgra','yuv420p10le','gray16le']){
  expect(()=>compileVideoFilterChain('hue').plan(source,4,4),source).toThrow(/not implemented|not supported|Unsupported video pixel format/);
  expect(()=>compileVideoFilterGraph('[0:v]hue[o]').plan({format:source,width:4,height:4},[null]),source).toThrow(/not implemented|not supported|Unsupported video pixel format/);
 }
 expect(()=>compileVideoFilterChain('hue=enable=1')).toThrow('timeline');expect(()=>compileVideoFilterGraph('[0:v]hue=enable=1[o]')).toThrow('timeline');expect(()=>compileVideoFilterChain('hue=h=t')).toThrow('per-frame variable');
 const source=frame('yuv420p',8,8,3),inputs=[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}];
 const actors=createFrameActors('hue=h=60:s=1.5',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{for(const [command,argument]of [['h','30'],['H','1'],['s','2'],['b','1'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('hue',command,argument),command).toThrow('hue runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect(Buffer.from(tight(result.event!.frame))).toEqual(Buffer.from(naive(source,parseHueOptions('h=60:s=1.5'))));}finally{actors.dispose();}
 // enable= over n: frames 0 and 2 pass through unchanged, frames 1 and 3 are filtered.
 const timeline=createFrameActors('hue=s=0:b=1:enable=mod(n\\,2)',{maxSteps:256,maxQueuedFrames:8,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{
  const sources=[0,1,2,3].map(n=>({...frame('yuv420p',8,8,10+n),pts:{value:BigInt(n),timeBase:{num:1n,den:25n}}}));
  for(const input of sources)timeline.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});timeline.endInput(0,-541478725,4n);
  for(const [n,input]of sources.entries()){const result=await timeline.readFrame(0);expect(result.code,`frame ${n}`).toBe(0);expect(Buffer.from(tight(result.event!.frame)),`frame ${n}`).toEqual(Buffer.from(n%2?naive(input,parseHueOptions('s=0:b=1')):tight(input)));}
 }finally{timeline.dispose();}
});
