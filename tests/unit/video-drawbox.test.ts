import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {drawboxConfigure,drawboxExecutableFormats,drawboxOperator,drawboxPackedBlendLut,drawboxPixelFormats,drawboxPlanarBlendLut,drawboxVariables,drawboxVideoFrame,drawboxYuvColor,drawgridOperator,parseDrawboxOptions} from '../../packages/avfilter/src/video-ops/drawbox.js';
import type {DrawboxBox,DrawboxStep} from '../../packages/avfilter/src/video-ops/drawbox.js';
import {VideoFilterParseError} from '../../packages/avfilter/src/video-ops/descriptor.js';
/** Padded planes with odd strides; noise plus 0/16/128/235/255 runs. */
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height);let state=seed*7919+width*131+height;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((seed+index)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%11<2?[0,16,128,235,255][i%5]!:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
const tight=(output:VideoFrameData)=>{const layout=pixelLayout(output.pixelFormat,output.width,output.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(output.planes[index]!.subarray(y*output.linesizes[index]!,y*output.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
/** The exact value a * b + c of three doubles as a BigInt over 2^200, rounded once by Number(BigInt) (round to nearest, ties to
 * even) and scaled back: an independent fma for the operand ranges of the blend (no operand has bits below 2^-200). */
const exactFma=(a:number,b:number,c:number)=>{
 const dyadic=(value:number)=>{if(value===0)return 0n;let exponent=0,mantissa=value;while(!Number.isInteger(mantissa)){mantissa*=2;exponent++;}return BigInt(mantissa)<<BigInt(200-exponent);};
 const scaledA=dyadic(a),scaledB=dyadic(b),scaledC=dyadic(c);
 return Number(scaledA*scaledB/(1n<<200n)+scaledC)/2**200;
};
const i32=(value:number)=>Number(BigInt.asIntN(32,BigInt(value)));
/** Independent restatement of vf_drawbox.c's filter_frame: membership from the box or grid formulas in BigInt-wrapped 32-bit
 * arithmetic, chroma samples blended once for each covered luma sample (counted first, then the blend applied that many
 * times), the CCIR colour from the macro text, the double blend through exactFma and the float blend through fround. */
const naive=(input:VideoFrameData,step:DrawboxStep,box:DrawboxBox)=>{
 const out=tight(input),layout=pixelLayout(input.pixelFormat,input.width,input.height),W=input.width,H=input.height;
 const inside=(x:number,y:number)=>{
  if(step.name==='drawgrid'){const mod=(value:number,m:number)=>((value%m)+m)%m;return mod(i32(x-box.x),box.w)<box.thickness||mod(i32(y-box.y),box.h)<box.thickness;}
  if(x<Math.max(box.x,0)||x>=Math.min(i32(box.x+box.w),W)||y<Math.max(box.y,0)||y>=Math.min(i32(box.y+box.h),H))return false;
  return i32(y-box.y)<box.thickness||i32(box.y+box.h-1-y)<box.thickness||i32(x-box.x)<box.thickness||i32(box.x+box.w-1-x)<box.thickness;
 };
 const packed:Record<string,readonly number[]>={rgb24:[0,1,2],bgr24:[2,1,0],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]},map=packed[input.pixelFormat];
 const alphaFormat=input.pixelFormat==='yuva420p'||map?.length===4,replace=alphaFormat&&step.replace,invert=step.color==='invert';
 if(map){
  const rgba=invert?[0,0,0,0]:step.color as readonly number[],f=Math.fround,alpha=f(rgba[3]!/255);
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
   if(!inside(x,y))continue;const at=y*W*map.length+x*map.length;
   for(let channel=0;channel<(replace&&!invert?4:3);channel++){const index=at+map[channel]!;out[index]=invert?255-out[index]!:replace?rgba[channel]!:Math.trunc(f(f(1-alpha)*out[index]!+f(alpha*rgba[channel]!)));}
  }
  return out;
 }
 const [r,g,b,a]=invert?[0,0,0,0]:step.color as readonly number[],fix=(value:number)=>Math.floor(value*1024+0.5);
 const yuv=[Math.floor((fix(0.299*219/255)*r!+fix(0.587*219/255)*g!+fix(0.114*219/255)*b!+512+16*1024)/1024),Math.floor((-fix(0.16874*224/255)*r!-fix(0.33126*224/255)*g!+fix(0.5*224/255)*b!+511)/1024)+128,Math.floor((fix(0.5*224/255)*r!-fix(0.41869*224/255)*g!-fix(0.08131*224/255)*b!+511)/1024)+128,a!];
 const alpha=yuv[3]!/255,blend=(value:number,color:number)=>Math.trunc(exactFma(1-alpha,value,alpha*color));
 const [luma,cb,cr,alphaPlane]=layout.planes,hsub=luma!.width===cb!.width?0:1,vsub=luma!.height===cb!.height?0:1,coverage=new Map<number,number>();
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){
  if(!inside(x,y))continue;const index=luma!.offset+y*luma!.rowBytes+x;
  if(invert){out[index]=255-out[index]!;continue;}
  out[index]=replace?yuv[0]!:blend(out[index]!,yuv[0]!);if(replace)out[alphaPlane!.offset+y*alphaPlane!.rowBytes+x]=yuv[3]!;
  const chroma=(y>>vsub)*cb!.rowBytes+(x>>hsub);coverage.set(chroma,(coverage.get(chroma)??0)+1);
 }
 for(const [chroma,count]of coverage)for(const [plane,color]of [[cb!,yuv[1]!],[cr!,yuv[2]!]] as const){const index=plane.offset+chroma;if(replace)out[index]=color;else for(let k=0;k<count;k++)out[index]=blend(out[index]!,color);}
 return out;
};
const failure=(name:'drawbox'|'drawgrid',options:string,timeline=false)=>{try{parseDrawboxOptions(name,options,timeline);}catch(error){return error as VideoFilterParseError;}throw new Error(`${options} parsed`);};
const configureFailure=(step:DrawboxStep,link:Parameters<typeof drawboxConfigure>[1])=>{try{drawboxConfigure(step,link);}catch(error){return error as VideoFilterParseError;}throw new Error('configured');};
it('parses drawbox and drawgrid options: defaults, positionals, aliases, colours, replace, native errors and refusals',()=>{
 expect(parseDrawboxOptions('drawbox',null)).toEqual({name:'drawbox',x:'0',y:'0',w:'0',h:'0',t:'3',color:[0,0,0,255],replace:false});
 expect(parseDrawboxOptions('drawgrid',null)).toEqual({name:'drawgrid',x:'0',y:'0',w:'0',h:'0',t:'1',color:[0,0,0,255],replace:false});
 expect(Object.isFrozen(parseDrawboxOptions('drawbox',''))).toBe(true);
 // Shorthand order skips aliases: x, y, width, height, color, thickness, replace (box_source for drawbox only).
 expect(parseDrawboxOptions('drawbox','1:2:3:4:red@0.5:5:1')).toEqual({name:'drawbox',x:'1',y:'2',w:'3',h:'4',t:'5',color:[255,0,0,127],replace:true});
 expect(parseDrawboxOptions('drawgrid','w=4:width=5:height=6:h=7:c=blue:color=0x102030:thickness=fill:t=2')).toEqual({name:'drawgrid',x:'0',y:'0',w:'5',h:'7',t:'2',color:[16,32,48,255],replace:false});
 for(const [text,rgba]of [['DarkOrange',[255,140,0,255]],['#ff00ff80',[255,0,255,128]],['0x40c08080@0xff',[64,192,128,255]],['white@0.25',[255,255,255,63]],['808080',[128,128,128,255]]] as const)expect(parseDrawboxOptions('drawbox',`c=${text}`).color,text).toEqual(rgba);
 expect(parseDrawboxOptions('drawbox','c=invert').color).toBe('invert');expect(parseDrawboxOptions('drawbox','replace=true').replace).toBe(true);expect(parseDrawboxOptions('drawbox','replace=0').replace).toBe(false);
 // Native errors keep their messages and statuses.
 for(const [name,options,message,code]of [['drawbox','zz=1',"Error applying option 'zz' to filter 'drawbox': Option not found",8],['drawgrid','box_source=a',"Error applying option 'box_source' to filter 'drawgrid': Option not found",8],
  ['drawbox','replace=2',"Error applying option 'replace' to filter 'drawbox': Invalid argument",234],['drawbox','c=foo',"Cannot find color 'foo'",234],['drawbox','c=0x12345',"Invalid 0xRRGGBB[AA] color string: '12345'",234],
  ['drawgrid','c=red@2',"Invalid alpha value specifier '2' in 'red@2'",234],['drawbox','c=invert@0.5',"Cannot find color 'invert'",234],['drawbox','box_source=zz','Error box source: zz',234],['drawbox','1:2:3:4:red:5:1:x:9',"No option name near '9'",234],
  ['drawgrid','1:2:3:4:red:5:1:9',"No option name near '9'",234]] as const){
  const error=failure(name,options);expect(error.message,options).toBe(message);expect(error.exitCode,options).toBe(code);
 }
 // Refusals (exit 1), after Native's own option and init errors.
 for(const [options,message]of [['x=time(0)',"'time'"],['w=random(1)*4',"'random'"],['t=print(2)',"'print'"],['c=random','random'],['box_source=side_data_detection_bboxes','box_source'],['threads=2','generic option threads'],
  ['enable=1','timeline'],[`x=${Array(70).fill('1').join('+')}`,"evaluator's bounds"],[`y=${'1'.repeat(300)}`,"evaluator's bounds"]] as const){
  const error=failure('drawbox',options);expect(error.message,options).toContain(message);expect(error.exitCode,options).toBe(1);
 }
 expect(failure('drawbox','x=time(0):c=foo').message).toBe("Cannot find color 'foo'");expect(failure('drawbox','enable=1:zz=2').exitCode).toBe(8);
 // The activation parser keeps the validated enable expression.
 expect(parseDrawboxOptions('drawbox','t=1:enable=gte(n\\,1)',true)).toEqual({name:'drawbox',x:'0',y:'0',w:'0',h:'0',t:'1',color:[0,0,0,255],replace:false,enableExpression:'gte(n,1)'});
 expect(()=>parseDrawboxOptions('drawgrid','enable=gte(n',true)).toThrow('enable');
 // The pinned pix_fmts in declared order; the members with frame storage here run.
 expect(drawboxPixelFormats).toEqual(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuvj444p','yuvj422p','yuvj420p','yuv440p','yuvj440p','yuva420p','yuva422p','yuva444p','rgb24','bgr24','rgba','bgra','argb','abgr','0rgb','0bgr','rgb0','bgr0']);
 expect([...drawboxExecutableFormats]).toEqual(['yuv444p','yuv422p','yuv420p','yuva420p','rgb24','bgr24','rgba','bgra','argb','abgr']);
 expect(drawboxVariables).toEqual(['dar','hsub','vsub','in_h','ih','in_w','iw','sar','x','y','h','w','t','fill']);
 for(const [name,operator]of [['drawbox',drawboxOperator],['drawgrid',drawgridOperator]] as const){
  expect(videoOperator(name)).toBe(operator);expect(operator.formats!(parseDrawboxOptions(name,null))).toBe(drawboxPixelFormats);
  expect(operator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(operator.refusesCommands).toBe(true);expect(operator.timeline).toBe(true);expect(operator.geometryCommands).toBeUndefined();
 }
});
it('evaluates config_input like vf_drawbox.c: six rounds, cross references, fill, truncation, zero sizes, NaN failures and refusals',()=>{
 const link={format:'yuv420p',width:17,height:9},box=(name:'drawbox'|'drawgrid',options:string,shape:Parameters<typeof drawboxConfigure>[1]=link)=>drawboxConfigure(parseDrawboxOptions(name,options),shape);
 expect(box('drawbox','')).toEqual({x:0,y:0,w:17,h:9,thickness:3});expect(box('drawgrid','')).toEqual({x:0,y:0,w:17,h:9,thickness:1});
 expect(box('drawbox','x=1.9:y=-0.9:w=3.99:h=-2.5:t=1.7')).toEqual({x:1,y:0,w:3,h:9,thickness:1});
 // Each round reads the previous round's values: x from w converges once w is known, (iw-w)/2 centres the box.
 expect(box('drawbox','x=w/2:w=iw/3:y=h:h=ih/4')).toEqual({x:2,y:2,w:5,h:2,thickness:3});
 expect(box('drawbox','x=(iw-w)/2:y=(ih-h)/2:w=iw/2:h=ih/2')).toEqual({x:4,y:2,w:8,h:4,thickness:3});
 // fill is VAR_MAX: iw for x, ih for y, iw - x for w, ih - y for h and INT_MAX for t.
 expect(box('drawbox','x=fill-3:y=fill/3:w=fill:h=fill:t=fill')).toEqual({x:14,y:3,w:3,h:6,thickness:2147483647});
 expect(box('drawbox','x=hsub+1:y=vsub*3:w=dar*4:h=sar*3',{format:'rgb24',width:16,height:8})).toEqual({x:1,y:0,w:8,h:3,thickness:3});
 expect(box('drawbox','x=hsub:y=vsub:w=in_w-iw+ih:h=in_h',{format:'yuv422p',width:6,height:4})).toEqual({x:1,y:0,w:4,h:4,thickness:3});
 expect(box('drawbox','x=st(0\\,3)+ld(0):t=1')).toEqual({x:6,y:0,w:17,h:9,thickness:1});
 expect(box('drawbox','w=4:h=5',{format:'rgb24',width:16,height:8,sampleAspectRatio:{num:0n,den:1n}})).toEqual({x:0,y:0,w:4,h:5,thickness:3});
 expect(box('drawbox','w=sar*4',{format:'rgb24',width:16,height:8,sampleAspectRatio:{num:3n,den:2n}}).w).toBe(6);
 // The last round fails on a parse error or NaN with Native's message, in x, y, w, h, t order; earlier rounds may be NaN.
 for(const [options,expression]of [['x=foo','foo'],['x=0/0','0/0'],['x=w:w=x','w'],['y=1:t=t','t'],['w=(','('],['x=1:h=ld(1)/0*0','ld(1)/0*0']] as const){
  const error=configureFailure(parseDrawboxOptions('drawbox',options),link);expect(error.message,options).toBe(`Error when evaluating the expression '${expression}'.`);expect(error.exitCode,options).toBe(234);
 }
 // Values whose double-to-int conversion is platform dependent are refused: out of range at the end, or a NaN x feeding fill in w.
 for(const options of ['x=1e10','y=-1/0','w=3e9','t=-2147483649','x=w:w=fill','y=h+1:h=fill/2'])expect(configureFailure(parseDrawboxOptions('drawbox',options),link).exitCode,options).toBe(1);
 expect(box('drawbox','x=w:w=5')).toEqual({x:5,y:0,w:5,h:9,thickness:3});expect(box('drawbox','x=-2147483648:w=2147483647:t=-2147483648')).toEqual({x:-2147483648,y:0,w:2147483647,h:9,thickness:-2147483648});
 for(const format of ['yuv440p','yuvj420p','0rgb','gray'])expect(configureFailure(parseDrawboxOptions('drawbox',null),{format,width:4,height:4}).message,format).toContain('not implemented');
});
it('converts the colour with RGB_TO_*_CCIR and blends with the contracted double and float formulas',()=>{
 // Native on 1x1 yuv444p with c=black, white, red, lime and blue gives 108080, eb8080, 515af0, 903622 and 29f06e.
 expect(drawboxYuvColor([0,0,0,255])).toEqual([16,128,128,255]);expect(drawboxYuvColor([255,255,255,7])).toEqual([235,128,128,7]);expect(drawboxYuvColor([255,0,0,255])).toEqual([81,90,240,255]);
 expect(drawboxYuvColor([0,255,0,255])).toEqual([144,54,34,255]);expect(drawboxYuvColor([0,0,255,255])).toEqual([41,240,110,255]);
 for(let alpha=0;alpha<256;alpha+=5)for(const color of [0,16,128,235,255,77]){
  const planar=drawboxPlanarBlendLut(alpha,color),packed=drawboxPackedBlendLut(alpha,color),f=Math.fround,fa=f(alpha/255);
  for(let v=0;v<256;v++){
   expect(planar[v],`${alpha} ${color} ${v}`).toBe(Math.trunc(exactFma(1-alpha/255,v,alpha/255*color)));
   expect(packed[v],`${alpha} ${color} ${v}`).toBe(Math.trunc(f(exactFma(f(1-fa),v,f(fa*color)))));
  }
 }
 // The contraction is visible: a separately rounded sum differs from the fused one on some entries.
 let differs=0;for(let alpha=1;alpha<255;alpha++)for(const color of [16,128,235]){const lut=drawboxPlanarBlendLut(alpha,color),a=alpha/255;for(let v=0;v<256;v++)if(Math.trunc((1-a)*v+a*color)!==lut[v])differs++;}
 expect(differs).toBeGreaterThan(0);
 expect(drawboxPlanarBlendLut(255,77).every(value=>value===77)).toBe(true);expect([...drawboxPlanarBlendLut(0,77)]).toEqual(Array.from({length:256},(_,i)=>i));
});
it('draws like the independent restatement on every executable format, size and option set',()=>{
 const options:readonly (readonly ['drawbox'|'drawgrid',string])[]=[['drawbox',''],['drawbox','1:1:4:3:red:1'],['drawbox','x=-2:y=5:w=6:h=6:c=0x40c08080:t=fill'],['drawbox','2:2:3:3:invert:t=1'],['drawbox','c=red@0.3:replace=1:t=2'],
  ['drawbox','x=3:y=1:w=iw-5:h=ih/2:c=green@0.77:t=fill'],['drawbox','x=2147483000:w=2147483000:t=fill'],['drawbox','y=-2147483600:h=2147483640:t=2147483647:c=white@0.5'],['drawbox','w=-5:h=-1:t=-3'],['drawbox','c=invert:replace=1:t=fill'],
  ['drawbox','x=1:y=1:w=3:h=3:c=#ff00ff80:replace=1:t=1'],['drawgrid',''],['drawgrid','w=3:h=3:t=1:c=white'],['drawgrid','1:2:4:3:blue@0.5:2'],['drawgrid','w=iw/2:h=ih/2:c=invert'],['drawgrid','x=-7:y=-3:w=4:h=3:t=0'],
  ['drawgrid','x=-2147483648:y=2147483647:w=5:h=4:t=2:c=yellow@0.01'],['drawgrid','w=2:h=1:t=1:c=Darkorange@0x80:replace=1']];
 let compared=0;
 for(const pixelFormat of drawboxExecutableFormats)for(const [width,height]of [[1,1],[2,3],[3,1],[6,5],[17,9]] as const)for(const [name,option]of options){
  const step=parseDrawboxOptions(name,option),input=frame(pixelFormat,width,height,width*height+option.length),box=drawboxConfigure(step,{format:pixelFormat,width,height}),actual=drawboxVideoFrame(input,step,box,{maxFrameBytes:1<<20});
  expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.pts).not.toBe(input.pts);expect([actual.width,actual.height]).toEqual([width,height]);
  expect(Buffer.from(tight(actual)),`${pixelFormat} ${width}x${height} ${name}=${option}`).toEqual(Buffer.from(naive(input,step,box)));compared++;
 }
 expect(compared).toBe(10*5*options.length);
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseDrawboxOptions('drawbox',null),box={x:0,y:0,w:2,h:2,thickness:1};
 for(const pixelFormat of ['gray','nv12','gbrp','yuv420p10le','yuva444p','yuv410p','yuv411p','yuv440p','0rgb','rgb0'])expect(()=>drawboxVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,box,{maxFrameBytes:64}),pixelFormat).toThrow(/not implemented/);
 const src=frame('yuv420p',5,3);
 expect(()=>drawboxVideoFrame(src,step,box,{maxFrameBytes:20})).toThrow('allocation limit');expect(()=>drawboxVideoFrame(src,step,box,{maxFrameBytes:30})).toThrow('plane storage exceeds');
 expect(()=>drawboxVideoFrame({...src,planes:src.planes.slice(1)},step,box,{maxFrameBytes:64})).toThrow('plane count');expect(()=>drawboxVideoFrame({...src,linesizes:[1,3,3]},step,box,{maxFrameBytes:64})).toThrow('stride or storage');
 expect(()=>drawboxVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,box,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{...step,color:[0,0,0,256]},{...step,color:'red'},{...step,replace:1},{...step,x:3},{...step,name:'drawgraph'}])expect(()=>drawboxVideoFrame(src,bad as unknown as DrawboxStep,box,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid drawbox settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>drawboxVideoFrame(src,step,box,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans drawbox and drawgrid on every path, refuses formats without storage, sar/dar off square links and runtime commands, and honours enable= on the actors',async()=>{
 const plan=compileVideoFilterChain('drawbox=1:1:3:3:red,hflip').plan('gray',8,8);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','rgb24'],['drawbox','rgb24'],['hflip','rgb24']]);expect(plan.stateBytes).toBe(0);
 expect(compileVideoFilterChain('drawgrid').plan('yuv420p',3,3).stages.map(stage=>stage.operation??'scale')).toEqual(['drawgrid']);
 expect(compileVideoFilterGraph('[0:v]drawbox=t=1[o]').plan({format:'yuva420p',width:4,height:4},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuva420p');
 for(const source of ['yuv440p','yuva444p','yuv420p10le','gray16le']){
  expect(()=>compileVideoFilterChain('drawbox').plan(source,4,4),source).toThrow(/not implemented|not supported|Unsupported video pixel format/);
  expect(()=>compileVideoFilterGraph('[0:v]drawgrid[o]').plan({format:source,width:4,height:4},[null]),source).toThrow(/not implemented|not supported|Unsupported video pixel format/);
 }
 // config_input failures and refusals surface at plan time.
 expect(()=>compileVideoFilterChain('drawbox=x=foo').plan('yuv420p',4,4)).toThrow("Error when evaluating the expression 'foo'.");expect(()=>compileVideoFilterChain('drawbox=x=1e10').plan('yuv420p',4,4)).toThrow('int range');
 expect(()=>compileVideoFilterChain('drawbox=enable=1')).toThrow('timeline');expect(()=>compileVideoFilterGraph('[0:v]drawgrid=enable=1[o]')).toThrow('timeline');
 expect(()=>drawboxOperator.geometry!(parseDrawboxOptions('drawbox','w=dar*2'),[{format:'rgb24',width:4,height:4,sampleAspectRatio:{num:2n,den:1n}}])).toThrow('sar or dar');
 expect(drawboxOperator.geometry!(parseDrawboxOptions('drawbox','w=3'),[{format:'rgb24',width:4,height:4,sampleAspectRatio:{num:2n,den:1n}}])).toEqual({width:4,height:4});
 // The timed planner configures the link with its sample aspect ratio.
 const timed=drawboxOperator.timedGeometry!(parseDrawboxOptions('drawbox','w=sar*2',true),{input:{format:'rgb24',width:8,height:4,sampleAspectRatio:{num:3n,den:2n}},inputs:[],outputFormat:null,numericProfile:'darwin-arm64',upstream:[]});
 expect(timed.width).toBe(8);expect((timed.step as DrawboxStep).configured).toEqual({format:'rgb24',width:8,height:4,sampleAspectRatio:{num:3n,den:2n}});
 const configured=timed.step as DrawboxStep,source=frame('rgb24',8,4,5);
 expect(Buffer.from(tight(drawboxOperator.frame!(source,configured,{maxFrameBytes:1<<12})))).toEqual(Buffer.from(naive(source,configured,{x:0,y:0,w:3,h:4,thickness:3})));
 const yuv=frame('yuv420p',8,8,3),inputs=[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}],boxStep=parseDrawboxOptions('drawbox','1:2:5:4:red@0.6:1');
 const actors=createFrameActors('drawbox=1:2:5:4:red@0.6:1',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{for(const [command,argument]of [['x','3'],['color','blue'],['t','2'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('drawbox',command,argument),command).toThrow('drawbox runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:yuv});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect(Buffer.from(tight(result.event!.frame))).toEqual(Buffer.from(naive(yuv,boxStep,drawboxConfigure(boxStep,{format:'yuv420p',width:8,height:8}))));}finally{actors.dispose();}
 // enable= over n: frames 0 and 2 pass through unchanged, frames 1 and 3 get the grid.
 const timeline=createFrameActors('drawgrid=w=3:h=3:c=white:enable=mod(n\\,2)',{maxSteps:256,maxQueuedFrames:8,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs});
 try{
  const sources=[0,1,2,3].map(n=>({...frame('yuv420p',8,8,10+n),pts:{value:BigInt(n),timeBase:{num:1n,den:25n}}})),grid=parseDrawboxOptions('drawgrid','w=3:h=3:c=white');
  for(const input of sources)timeline.sendFrameInput(0,{kind:'frame',duration:1n,frame:input});timeline.endInput(0,-541478725,4n);
  for(const [n,input]of sources.entries()){const result=await timeline.readFrame(0);expect(result.code,`frame ${n}`).toBe(0);expect(Buffer.from(tight(result.event!.frame)),`frame ${n}`).toEqual(Buffer.from(n%2?naive(input,grid,drawboxConfigure(grid,{format:'yuv420p',width:8,height:8})):tight(input)));}
 }finally{timeline.dispose();}
});
