import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorizeOperator,colorizePixelFormats,colorizeVideoFrame,parseColorizeOptions} from '../../packages/avfilter/src/video-ops/colorize.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of hsl2rgb/hue2rgb/rgb2yuv and the slice kernels with every C float op rounded to float32. */
const naive=(input:VideoFrameData,hue:number,saturation:number,lightness:number,mix:number)=>{
 const f=Math.fround,layout=pixelLayout(input.pixelFormat,input.width,input.height);
 const h2=(p:number,q:number,t:number)=>{t=f(t);if(t<0)t=f(t+1);if(t>1)t=f(t-1);if(t<f(1/6))return f(p+f(f(f(f(q-p)*6)*t)));if(t<f(0.5))return q;if(t<f(2/3))return f(p+f(f(f(f(q-p)*f(f(f(2/3)-t)))*6)));return p;};
 const hh=f(hue/360);let r:number,g:number,b:number;
 if(saturation===0)r=g=b=lightness;else{const q=lightness<f(0.5)?f(lightness*f(1+saturation)):f(f(lightness+saturation)-f(lightness*saturation)),p=f(f(2*lightness)-q);r=h2(p,q,f(hh+f(1/3)));g=h2(p,q,hh);b=h2(p,q,f(hh-f(1/3)));}
 const yv=Math.trunc(((0.21260*219.0/255.0)*r+(0.71520*219.0/255.0)*g+(0.07220*219.0/255.0)*b)*255);
 const u=Math.trunc((-(0.11457*224.0/255.0)*r-(0.38543*224.0/255.0)*g+(0.50000*224.0/255.0)*b+0.5)*255);
 const v=Math.trunc(((0.50000*224.0/255.0)*r-(0.45415*224.0/255.0)*g-(0.04585*224.0/255.0)*b+0.5)*255);
 const out=new Uint8Array(layout.bytes),luma=layout.planes[0]!;
 for(let y=0;y<luma.height;y++){const yBase=y*input.linesizes[0]!,outBase=y*luma.rowBytes;for(let x=0;x<luma.width;x++)out[outBase+x]=Math.trunc(f(yv+f(f(input.planes[0]![yBase+x]!-yv)*mix)));}
 out.fill(u&0xff,layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes);out.fill(v&0xff,layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes);
 if(layout.planes.length>3){const alpha=layout.planes[3]!;for(let y=0;y<alpha.height;y++)out.set(input.planes[3]!.subarray(y*input.linesizes[3]!,y*input.linesizes[3]!+alpha.rowBytes),alpha.offset+y*alpha.rowBytes);}
 return out;
};
it('parses declared defaults, shorthand, expressions, constants and refusals',()=>{
 expect(parseColorizeOptions(null)).toEqual({name:'colorize',hue:0,saturation:0.5,lightness:0.5,mix:1});expect(Object.isFrozen(parseColorizeOptions(''))).toBe(true);
 expect(parseColorizeOptions('120:0.5:0.5:0.5')).toEqual({name:'colorize',hue:120,saturation:0.5,lightness:0.5,mix:0.5});
 expect(parseColorizeOptions('hue=120:saturation=0.8:lightness=0.3:mix=0.7')).toEqual({name:'colorize',hue:120,saturation:Math.fround(0.8),lightness:Math.fround(0.3),mix:Math.fround(0.7)});
 expect(parseColorizeOptions('hue=0.5+359.5').hue).toBe(360);expect(parseColorizeOptions('saturation=1/3').saturation).toBe(Math.fround(1/3));expect(parseColorizeOptions('hue=max').hue).toBe(360);expect(parseColorizeOptions('mix=max').mix).toBe(1);expect(parseColorizeOptions('lightness=min').lightness).toBe(0);expect(parseColorizeOptions('saturation=none').saturation).toBe(0);expect(parseColorizeOptions('hue=default').hue).toBe(0);expect(parseColorizeOptions('mix=default').mix).toBe(1);
 expect(parseColorizeOptions('hue=360').hue).toBe(360);const edge=parseColorizeOptions('359.5:1:0:0');expect([edge.hue,edge.saturation,edge.lightness,edge.mix]).toEqual([359.5,1,0,0]);
 for(const [options,message]of [['hue=361','Invalid colorize hue'],['hue=-0.1','Invalid colorize hue'],['saturation=1.5','Invalid colorize saturation'],['saturation=-0.1','Invalid colorize saturation'],['lightness=2','Invalid colorize lightness'],['mix=-0.1','Invalid colorize mix'],['mix=1.5','Invalid colorize mix'],['hue=abc','Invalid colorize hue'],['hue=0/0','Invalid colorize hue'],['hue=sqrt(-1)','Invalid colorize hue'],['hue=','Invalid colorize hue'],['hue=all','Invalid colorize hue'],['foo=1','Unsupported colorize option'],['enable=1','timeline'],['threads=1','Unsupported colorize option'],['1:2:3:4:5','']] as const)expect(()=>parseColorizeOptions(options),options).toThrow(message);
 // The pinned vf_colorize.c pix_fmts in declared order: planar YUV/YUVA only — no GBRP, no gray, no packed.
 expect(colorizePixelFormats).toEqual('yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le'.split(' '));expect(colorizeOperator.formats!(parseColorizeOptions(null))).toBe(colorizePixelFormats);expect(Object.isFrozen(colorizePixelFormats)).toBe(true);
 expect(videoOperator('colorize')).toBe(colorizeOperator);expect(colorizeOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorizeOperator.timeline).toBeUndefined();expect(colorizeOperator.geometryCommands).toBeUndefined();
});
it('runs the hsl-to-yuv kernel like native: luma lerp, constant chroma, alpha passthrough',()=>{
 for(const [pixelFormat,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,3],['yuva420p',8,6]] as const){
  const input=frame(pixelFormat,width,height,11);
  for(const [hue,saturation,lightness,mix]of [[0,0.5,0.5,1],[120,0.8,0.3,0.7],[240,0.2,0.8,0.5],[360,1,0,0],[60,0,1,0.25],[200,0.9,0.4,0]] as const){
   const step={name:'colorize' as const,hue:Math.fround(hue),saturation:Math.fround(saturation),lightness:Math.fround(lightness),mix:Math.fround(mix)};
   const actual=colorizeVideoFrame(input,step,{maxFrameBytes:1<<20});
   expect(actual.pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.metadata.keep).toBeUndefined();
   const layout=pixelLayout(pixelFormat,width,height),expected=naive(input,step.hue,step.saturation,step.lightness,step.mix);
   expect([...actual.planes[0]!],[pixelFormat,hue,saturation,lightness,mix].join('/')).toEqual([...expected.subarray(0,layout.planes[0]!.bytes)]);
   expect(actual.planes[1]).toEqual(expected.subarray(layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes));
   expect(actual.planes[2]).toEqual(expected.subarray(layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes));
   if(layout.planes.length>3){const alpha=layout.planes[3]!;for(let y=0;y<alpha.height;y++)expect([...actual.planes[3]!.subarray(y*alpha.rowBytes,(y+1)*alpha.rowBytes)]).toEqual([...input.planes[3]!.subarray(y*input.linesizes[3]!,y*input.linesizes[3]!+alpha.rowBytes)]);}
  }
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorizeOptions('');
 for(const pixelFormat of ['gray','gbrp','nv12','rgb24','rgba','yuv410p','monow','yuv420p10le'])expect(()=>colorizeVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('yuv420p',3,2);
 expect(()=>colorizeVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorizeVideoFrame({...src,planes:src.planes.slice(0,2)},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorizeVideoFrame({...src,linesizes:[src.linesizes[0]!,src.linesizes[1]!,0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorizeVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{hue:400,saturation:0.5,lightness:0.5,mix:1},{hue:0,saturation:2,lightness:0.5,mix:1},{hue:NaN,saturation:0.5,lightness:0.5,mix:1}])expect(()=>colorizeVideoFrame(src,{name:'colorize',...bad} as never,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow('Invalid colorize settings');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorizeVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorize on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('colorize=hue=120,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation)).toEqual(['colorize','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('yuv420p',8,8,3),output=plan.apply(source,{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.planes[0]).toHaveLength(64);expect(output.planes[1]!.every(v=>v===output.planes[1]![0])).toBe(true);
 expect(compileVideoFilterChain('colorize').plan('nv12',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv420p'],['colorize','yuv420p']]);
 expect(compileVideoFilterGraph('[0:v]colorize=lightness=0.5[o]').plan({format:'yuv420p',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('yuv420p');
 const actors=createFrameActors('colorize=hue=60',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{for(const [command,argument]of [['hue','120'],['saturation','0.5'],['lightness','0.5'],['mix','0.5'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorize',command,argument),command).toThrow('colorize runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.planes[0]).toHaveLength(64);}finally{actors.dispose();}
});
