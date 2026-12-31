import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {colorkeyOperator,colorholdOperator,colorkeyPixelFormats,colorkeyVideoFrame,parseAvColor,parseColorkeyOptions} from '../../packages/avfilter/src/video-ops/colorkey.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7)=>{
 const layout=pixelLayout(pixelFormat,width,height),plane=layout.planes[0]!,stride=plane.rowBytes+((seed*3)%5),data=new Uint8Array(stride*(height-1)+plane.rowBytes);
 for(let i=0;i<data.length;i++)data[i]=(i*37+seed*11)&255;
 return {width,height,pixelFormat,planes:[data],linesizes:[stride],pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of do_colorkey_pixel and the two slice kernels in binary64 like native. */
const naive=(input:VideoFrameData,step:ReturnType<typeof parseColorkeyOptions>,map:readonly [number,number,number,number])=>{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),[ro,go,bo,ao]=map,out=new Uint8Array(layout.bytes),similarity=step.similarity,iblend=Math.fround(1/step.blend),key=step.color;
 const pixel=(r:number,g:number,b:number)=>{
  const dr=r-key[0],dg=g-key[1],db=b-key[2],diff=Math.sqrt((dr*dr+dg*dg+db*db)/195075);
  return iblend<10000?Math.trunc(Math.min(1,Math.max(0,(diff-similarity)*iblend))*255):(diff>similarity?255:0);
 };
 for(let y=0;y<input.height;y++){const srcBase=y*input.linesizes[0]!,outBase=y*layout.planes[0]!.rowBytes;
  for(let x=0;x<input.width;x++){const base=srcBase+x*4,o=outBase+x*4,r=input.planes[0]![base+ro]!,g=input.planes[0]![base+go]!,b=input.planes[0]![base+bo]!,t=pixel(r,g,b);
   if(step.name==='colorkey'){out[o+ro]=r;out[o+go]=g;out[o+bo]=b;out[o+ao]=t;}
   else{if(t>0){const a=Math.trunc((r+g+b)/3),rt=255-t;out[o+ro]=(a*t+r*rt+127)>>8;out[o+go]=(a*t+g*rt+127)>>8;out[o+bo]=(a*t+b*rt+127)>>8;}else{out[o+ro]=r;out[o+go]=g;out[o+bo]=b;}out[o+ao]=input.planes[0]![base+ao]!;}}}
 return out;
};
const maps:Readonly<Record<string,readonly [number,number,number,number]>>={argb:[1,2,3,0],rgba:[0,1,2,3],abgr:[3,2,1,0],bgra:[2,1,0,3]};
it('parses av_parse_color forms, the name table and alpha suffixes like native',()=>{
 expect(parseAvColor('black')).toEqual([0,0,0,255]);expect(parseAvColor('red')).toEqual([255,0,0,255]);expect(parseAvColor('RED')).toEqual([255,0,0,255]);expect(parseAvColor('LimeGreen')).toEqual([50,205,50,255]);expect(parseAvColor('AliceBlue')).toEqual([240,248,255,255]);
 expect(parseAvColor('#ff0000')).toEqual([255,0,0,255]);expect(parseAvColor('0xff0000')).toEqual([255,0,0,255]);expect(parseAvColor('ff0000')).toEqual([255,0,0,255]);expect(parseAvColor('336699')).toEqual([51,102,153,255]);
 expect(parseAvColor('0x11223344')).toEqual([17,34,51,68]);expect(parseAvColor('#aabbccdd')).toEqual([170,187,204,221]);expect(parseAvColor('#-10000')).toEqual([255,0,0,255]);expect(parseAvColor('0x-10000')).toEqual([255,0,0,255]);
 expect(parseAvColor('red@0.5')).toEqual([255,0,0,127]);expect(parseAvColor('red@1')).toEqual([255,0,0,255]);expect(parseAvColor('red@0x80')).toEqual([255,0,0,128]);expect(parseAvColor('red@0X0.8p0')).toEqual([255,0,0,127]);expect(parseAvColor('red@0x0')).toEqual([255,0,0,0]);
 expect(parseAvColor('#00ff00@0.25')).toEqual([0,255,0,63]);expect(parseAvColor('blue@nan')).toEqual([0,0,255,0]);
 for(const bad of ['-10000','','#','notacolor','0XFF0000','##ff0000','ff000','ff00000','ff0000000','ff0000 ','ff 0000','red@','red@2','red@-0.1','red@1.5','red@0x100','red@0X80','red@0x','red@abc','red@0.5@x','random','Random','bikeshed','BIKESHED'])expect(()=>parseAvColor(bad),bad).toThrow(/color|Invalid/i);
});
it('parses colorkey and colorhold options: defaults, positionals, expressions, constants and refusals',()=>{
 expect(parseColorkeyOptions(null,'colorkey')).toEqual({name:'colorkey',color:[0,0,0],similarity:Math.fround(0.01),blend:0});expect(Object.isFrozen(parseColorkeyOptions('','colorhold'))).toBe(true);
 expect(parseColorkeyOptions('color=red:similarity=0.1:blend=0.3','colorkey')).toEqual({name:'colorkey',color:[255,0,0],similarity:Math.fround(0.1),blend:Math.fround(0.3)});
 expect(parseColorkeyOptions('0x336699:0.2:0.5','colorhold')).toEqual({name:'colorhold',color:[51,102,153],similarity:Math.fround(0.2),blend:Math.fround(0.5)});
 expect(parseColorkeyOptions('#ff0000','colorkey').color).toEqual([255,0,0]);expect(parseColorkeyOptions('LimeGreen','colorkey').color).toEqual([50,205,50]);
 expect(parseColorkeyOptions('similarity=0.5+0.1','colorkey').similarity).toBe(Math.fround(0.6));expect(parseColorkeyOptions('similarity=min','colorkey').similarity).toBe(Math.fround(0.00001));expect(parseColorkeyOptions('similarity=max','colorkey').similarity).toBe(1);expect(parseColorkeyOptions('blend=max','colorkey').blend).toBe(1);expect(parseColorkeyOptions('blend=none','colorkey').blend).toBe(0);expect(parseColorkeyOptions('similarity=default','colorkey').similarity).toBe(Math.fround(0.01));
 for(const [options,message]of [['similarity=0','similarity'],['similarity=1.5','similarity'],['similarity=-0.1','similarity'],['similarity=abc','similarity'],['blend=-0.1','blend'],['blend=1.5','blend'],['blend=abc','blend'],['color=notacolor','color'],['color=random','random'],['foo=1','Unsupported'],['enable=1','timeline'],['threads=1','Unsupported'],['red:0.1:0.2:0.3',''] as const] as const)expect(()=>parseColorkeyOptions(options,'colorkey'),options).toThrow(message);
 // The pinned vf_colorkey.c pix_fmts in declared order: packed RGBA at 8/16-bit — the 64-bit members are refused at plan time.
 expect(colorkeyPixelFormats).toEqual('argb rgba abgr bgra rgba64le bgra64le'.split(' '));expect(colorkeyOperator.formats!(parseColorkeyOptions(null,'colorkey'))).toBe(colorkeyPixelFormats);expect(colorholdOperator.formats!(parseColorkeyOptions(null,'colorhold'))).toBe(colorkeyPixelFormats);expect(Object.isFrozen(colorkeyPixelFormats)).toBe(true);
 expect(videoOperator('colorkey')).toBe(colorkeyOperator);expect(videoOperator('colorhold')).toBe(colorholdOperator);expect(colorkeyOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(colorholdOperator.paths).toEqual(colorkeyOperator.paths);expect(colorkeyOperator.timeline).toBeUndefined();expect(colorkeyOperator.geometryCommands).toBeUndefined();
});
it('runs the colorkey and colorhold kernels like native on every executable format',()=>{
 const steps=[parseColorkeyOptions('','colorkey'),parseColorkeyOptions('color=red:similarity=0.1:blend=0.3','colorkey'),parseColorkeyOptions('color=0x336699','colorkey'),parseColorkeyOptions('color=LimeGreen:blend=1','colorkey'),parseColorkeyOptions('','colorhold'),parseColorkeyOptions('color=red:similarity=0.1:blend=0.3','colorhold'),parseColorkeyOptions('color=0x336699','colorhold'),parseColorkeyOptions('color=green@0.5:blend=0.8','colorhold')];
 for(const pixelFormat of ['argb','rgba','abgr','bgra'])for(const [width,height]of [[7,5],[6,4],[4,2]] as const)for(const step of steps){
  const input=frame(pixelFormat,width,height,width*height+step.color[0]),actual=colorkeyVideoFrame(input,step,{maxFrameBytes:1<<20}),expected=naive(input,step,maps[pixelFormat]!);
  expect(actual.pixelFormat,pixelFormat).toBe(pixelFormat);expect(actual.pts).toEqual(input.pts);expect(actual.width).toBe(width);expect(actual.height).toBe(height);
  expect([...actual.planes[0]!],[pixelFormat,step.name,step.color.join(','),step.similarity,step.blend].join('/')).toEqual([...expected]);
 }
});
it('rejects unsupported layouts, budgets, malformed storage, settings and cancellation explicitly',()=>{
 const step=parseColorkeyOptions('','colorkey');
 for(const pixelFormat of ['rgb24','bgr24','gbrp','yuv420p','gray','nv12','rgba64le','bgra64le','argb64le'])expect(()=>colorkeyVideoFrame({width:2,height:2,pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},step,{maxFrameBytes:64}),pixelFormat).toThrow(/not supported|Unsupported video pixel format/);
 const src=frame('argb',3,2);
 expect(()=>colorkeyVideoFrame(src,step,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>colorkeyVideoFrame({...src,planes:[]},step,{maxFrameBytes:64})).toThrow('plane count');expect(()=>colorkeyVideoFrame({...src,linesizes:[0]},step,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>colorkeyVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},step,{maxFrameBytes:64})).toThrow('time base');
 for(const bad of [{name:'colorkey' as const,color:[300,0,0] as const,similarity:0.01,blend:0},{name:'colorkey' as const,color:[0,0,0] as const,similarity:NaN,blend:0},{name:'colorhold' as const,color:[0,0,0] as const,similarity:0.01,blend:-1}])expect(()=>colorkeyVideoFrame(src,bad,{maxFrameBytes:64}),JSON.stringify(bad)).toThrow(/Invalid colorkey settings|not supported/);
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>colorkeyVideoFrame(src,step,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans colorkey and colorhold on every path and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('format=argb,colorkey=color=red,hflip').plan('yuv420p',8,8);expect(plan.stages.map(stage=>stage.operation??'scale')).toEqual(['scale','colorkey','hflip']);expect(plan.stateBytes).toBe(0);
 const source=frame('argb',8,8,3),yuv=pixelLayout('yuv420p',8,8),output=plan.apply({...source,pixelFormat:'yuv420p',planes:yuv.planes.map(p=>new Uint8Array(p.bytes).fill(200)),linesizes:yuv.planes.map(p=>p.rowBytes)},{maxFrameBytes:1<<16,maxStateBytes:0});expect(output.pixelFormat).toBe('argb');
 expect(compileVideoFilterChain('colorkey').plan('rgb24',8,8).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','argb'],['colorkey','argb']]);
 expect(compileVideoFilterGraph('[0:v]colorhold=color=blue[o]').plan({format:'rgba',width:8,height:8},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('rgba');
 const actors=createFrameActors('colorkey=color=red',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'argb',width:8,height:8}}]});
 try{for(const [command,argument]of [['color','blue'],['similarity','0.2'],['blend','0.5'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorkey',command,argument),command).toThrow('colorkey runtime commands are not implemented');
  actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);expect(result.event!.frame.pixelFormat).toBe('argb');}finally{actors.dispose();}
});
