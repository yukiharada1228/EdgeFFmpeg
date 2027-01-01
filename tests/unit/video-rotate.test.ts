import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {configureRotate,parseRotateOptions,rotateExecutableFormats,rotateIntCos,rotateIntSin,rotateOperator,rotatePixelFormats,rotateVideoFrame} from '../../packages/avfilter/src/video-ops/rotate.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes:Uint8Array[]=[],linesizes:number[]=[];
 for(const [index,plane]of layout.planes.entries()){const stride=plane.rowBytes+((seed+index)%4),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+seed*11+index*101)&255;planes.push(data);linesizes.push(stride);}
 return {width,height,pixelFormat,planes,linesizes,pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** int_sin in plain binary64 arithmetic (every intermediate below 2^53), with C truncating division. */
const MOD=6588398,PI_FIX=3294199;
const series=(reduced:number)=>{let a=reduced,res=0;if(a>=4941298)a-=MOD;if(a>=1647099)a=PI_FIX-a;const a2=Math.trunc(a*a/1048576);for(let i=2;i<11;i+=2){res+=a;a=Math.trunc(-a*a2/(1048576*i*(i+1)));}return Math.floor((res+8)/16);};
/** 2^64 mod MOD, for the unsigned reduction of a negative int64. */
const twoTo64=(()=>{let value=1;for(let i=0;i<64;i++)value=value*2%MOD;return value;})();
const unsignedMod=(value:number)=>value>=0?value%MOD:(twoTo64+value%MOD+MOD)%MOD;
const naiveSin=(angle:number)=>series(unsignedMod(angle<0?PI_FIX-angle:angle));
const naiveCos=(angle:number)=>{const wrapped=((angle+1647099)%4294967296+4294967296)%4294967296,sum=wrapped>=2147483648?wrapped-4294967296:wrapped;return series(unsignedMod(angle< -1647099?PI_FIX-sum:sum));};
/** Per-pixel restatement of filter_frame/filter_slice: each sample position is computed directly from (i, j) instead of walking. */
const naive=(input:VideoFrameData,angle:number,width:number,height:number,bilinear:boolean,steps:readonly number[],subsampled:boolean,fill:readonly (readonly number[])[]|null)=>{
 const layout=pixelLayout(input.pixelFormat,width,height),out=new Uint8Array(layout.bytes);
 if(fill)for(const [p,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)out[plane.offset+y*plane.rowBytes+x]=fill[p]![x%steps[p]!]!;
 const angleInt=Math.max(-2147483648,Math.min(2147483647,Math.trunc(angle*1048576))),s=naiveSin(angleInt),c=naiveCos(angleInt),wrap=(value:bigint)=>Number(BigInt.asIntN(32,value));
 for(const [p,plane]of layout.planes.entries()){
  const sub=subsampled&&(p===1||p===2)?1:0,outw=Math.ceil(width/2**sub),outh=Math.ceil(height/2**sub),inw=Math.ceil(input.width/2**sub),inh=Math.ceil(input.height/2**sub),ps=steps[p]!,src=input.planes[p]!,ls=input.linesizes[p]!;
  const q=(value:number)=>Math.trunc(value/2),x0=q(-(outh-1)*s)+q(-(outw-1)*c)+q(65536*(inw-1)),y0=q(-(outh-1)*c)+q((outw-1)*s)+q(65536*(inh-1));
  for(let j=0;j<outh;j++)for(let i=0;i<outw;i++){
   const to=plane.offset+j*plane.rowBytes+i*ps;let from:number|null=null;
   if(Math.abs(angle)<2**-23&&outw===inw&&outh===inh)from=j*ls+i*ps;
   else if(Math.abs(angle-Math.PI/2)<2**-23&&outw===inh&&outh===inw)from=(outw-1-i)*ls+j*ps;
   else if(Math.abs(angle-Math.PI)<2**-23&&outw===inw&&outh===inh)from=(outh-1-j)*ls+(outw-1-i)*ps;
   else if(Math.abs(angle-3*Math.PI/2)<2**-23&&outw===inh&&outh===inw)from=i*ls+(outh-1-j)*ps;
   if(from!==null){for(let k=0;k<ps;k++)out[to+k]=src[from+k]!;continue;}
   const x=wrap(BigInt(x0)+BigInt(j)*BigInt(s)+BigInt(i)*BigInt(c)),y=wrap(BigInt(y0)+BigInt(j)*BigInt(c)-BigInt(i)*BigInt(s)),xf=Math.floor(x/65536),yf=Math.floor(y/65536);
   if(xf<-1||xf>inw||yf<-1||yf>inh)continue;
   const clamp=(value:number,max:number)=>value<0?0:value>max?max:value,ix=clamp(xf,inw-1),iy=clamp(yf,inh-1);
   for(let k=0;k<ps;k++){
    if(!bilinear){out[to+k]=src[iy*ls+ix*ps+k]!;continue;}
    const fx=x-xf*65536,fy=y-yf*65536,ix1=Math.min(ix+1,inw-1),iy1=Math.min(iy+1,inh-1),at=(cx:number,cy:number)=>src[cy*ls+cx*ps+k]!;
    const top=(65536-fx)*at(ix,iy)+fx*at(ix1,iy),bottom=(65536-fx)*at(ix,iy1)+fx*at(ix1,iy1);
    out[to+k]=Math.floor(((65536-fy)*top+fy*bottom)/2**32);
   }
  }
 }
 return out;
};
const steps:Readonly<Record<string,readonly number[]>>={gbrp:[1,1,1],argb:[4],rgba:[4],abgr:[4],bgra:[4],rgb24:[3],bgr24:[3],gray:[1],yuv444p:[1,1,1],yuv420p:[1,1,1],yuva420p:[1,1,1,1]};
/** ff_draw_color of black on the negotiated links: RGB zero with opaque alpha, MPEG-range YUV, full-range gray. */
const black:Readonly<Record<string,readonly (readonly number[])[]>>={gbrp:[[0],[0],[0]],argb:[[255,0,0,0]],rgba:[[0,0,0,255]],abgr:[[255,0,0,0]],bgra:[[0,0,0,255]],rgb24:[[0,0,0]],bgr24:[[0,0,0]],gray:[[0]],yuv444p:[[16],[128],[128]],yuv420p:[[16],[128],[128]],yuva420p:[[16],[128],[128],[255]]};
it('computes int_sin and the folded cosine like the reference object code',()=>{
 for(const value of [0,1,-1,1647099,-1647099,3294199,-3294199,1048576000,123456789,-123456789,2145836548,2145836549,2146435072,2147483647,-2147483648,-1647100])expect([rotateIntSin(value),rotateIntCos(value)],String(value)).toEqual([naiveSin(value),naiveCos(value)]);
 // Values checked against a C build of int_sin and against the reference output (the 2^31 saturation and the wrapped cosine).
 expect(rotateIntSin(2147483647)).toBe(-20530);expect(rotateIntSin(1048576000)).toBe(54187);expect(rotateIntSin(123456789)).toBe(-65366);expect(rotateIntSin(0)).toBe(0);expect(rotateIntSin(-1)).toBe(0);
 expect(rotateIntSin(1647099)).toBe(65536);expect(rotateIntCos(0)).toBe(65536);expect(rotateIntCos(2147483647)).not.toBe(rotateIntSin(2147483647+1647099-2**32));
});
it('parses rotate options: defaults, aliases, positionals, fill colours and refusals',()=>{
 expect(parseRotateOptions(null,true)).toEqual({name:'rotate',angle:'0',outWidth:'iw',outHeight:'ih',fill:[0,0,0,255],bilinear:true});expect(Object.isFrozen(parseRotateOptions('',false))).toBe(true);
 expect(parseRotateOptions('PI/6:ih:iw:red:0',true)).toEqual({name:'rotate',angle:'PI/6',outWidth:'ih',outHeight:'iw',fill:[255,0,0,255],bilinear:false});
 expect(parseRotateOptions('a=1:ow=2*iw:oh=ih+1:c=none:bilinear=no',false)).toEqual({name:'rotate',angle:'1',outWidth:'2*iw',outHeight:'ih+1',fill:null,bilinear:false});
 expect(parseRotateOptions('angle=1:out_w=3:out_h=4:fillcolor=0x336699@0.5',false).fill).toEqual([51,102,153,127]);
 expect(parseRotateOptions('t*0.5',false).scopedRefusal).toBeUndefined();expect(parseRotateOptions('t*0.5',true).scopedRefusal).toMatch('actor and timed paths only');
 for(const angle of ['n','t','st(0,1)','ld(0)','random(0)','in_w*t'])expect(parseRotateOptions(`a=${angle}`,true).scopedRefusal,angle).toMatch('actor and timed paths only');
 for(const angle of ['PI/6','rotw(1)','iw/ih','hsub*vsub','ow+oh'])expect(parseRotateOptions(`a=${angle}`,true).scopedRefusal,angle).toBeUndefined();
 for(const [options,message]of [['foo=1','Option not found'],['bilinear=2','Invalid argument'],['c=notacolor',"Cannot find color 'notacolor'"],['c=invert',"Cannot find color 'invert'"],['c=#12345','Invalid 0xRRGGBB'],['c=random','random'],
  ['enable=1','timeline'],['threads=2','generic option threads'],['a=time(0)','time'],['a=print(1)','print'],['a=t:c=none','fillcolor=none'],['a=n:c=none','fillcolor=none'],['ow='+'1+'.repeat(200)+'1',"evaluator's bounds"],['a=1:2:3:red:1:9','No option name']] as const)
  expect(()=>parseRotateOptions(options,false),options).toThrow(message);
 expect(rotatePixelFormats.length).toBe(34);expect(rotateExecutableFormats).toEqual(['gbrp','argb','rgba','abgr','bgra','rgb24','bgr24','gray','yuv444p','yuvj444p','yuv420p','yuvj420p','yuva420p']);
 expect(rotateOperator.formats!(parseRotateOptions(null,true))).toBe(rotatePixelFormats);expect(videoOperator('rotate')).toBe(rotateOperator);expect(rotateOperator.paths).toEqual(['linear','graph','stream','actor','timed']);expect(rotateOperator.refusesCommands).toBe(true);expect(rotateOperator.timeline).toBeUndefined();
});
it('configures output sizes like config_props, including the early return and the zero-size fallback',()=>{
 const size=(options:string,format='yuv420p',width=8,height=6)=>{const c=configureRotate(parseRotateOptions(options,false),{format,width,height},'darwin-arm64');return [c.width,c.height,c.invalid];};
 expect(size('')).toEqual([8,6,false]);expect(size('ow=ih:oh=iw')).toEqual([6,8,false]);expect(size('ow=oh*2:oh=3')).toEqual([6,3,false]);expect(size('oh=ow+1:ow=4')).toEqual([4,5,false]);
 expect(size('ow=hsub*10:oh=vsub*10')).toEqual([20,20,false]);expect(size('ow=hsub*10:oh=vsub*10','gbrp')).toEqual([10,10,false]);expect(size('ow=2.5:oh=2.49')).toEqual([3,2,false]);
 // rotw/roth: float sin/cos of the double angle; 8x6 at PI/6 is 9.93 x 9.20.
 expect(size('ow=rotw(PI/6):oh=roth(PI/6)')).toEqual([10,9,false]);expect(size('ow=rotw(0):oh=roth(PI/2)')).toEqual([8,8,false]);
 for(const options of ['oh=-5','ow=-5','ow=0','oh=1/0','ow=-1/0'])expect(size(options),options).toEqual([8,6,true]);
 expect(size('ow=0.2')).toEqual([8,6,false]);expect(size('oh=0.4:ow=3')).toEqual([3,6,false]);
 for(const [options,message]of [['a=foo',"Error occurred parsing angle expression 'foo'"],['ow=nan','option out_w'],['oh=t','option out_h'],['ow=n','option out_w'],['oh=foo','option out_h']] as const)expect(()=>size(options),options).toThrow(message);
 expect(()=>size('','yuv410p')).toThrow('rotate pixel format yuv410p is not implemented');expect(()=>size('','yuva444p')).toThrow('not implemented');
});
it('runs the rotate kernel like a per-pixel restatement on every executable format',()=>{
 let count=0;
 for(const format of Object.keys(steps))for(const [width,height,options]of [[7,5,'PI/6'],[6,4,'-PI/4:bilinear=0'],[7,5,'PI/2:ow=ih:oh=iw'],[7,5,'PI'],[6,9,'3*PI/2:ow=ih:oh=iw'],[7,5,'0'],[7,5,'PI/2'],[5,7,'2:ow=11:oh=3:c=none'],[9,6,'10*PI+0.3'],[6,6,'2047:c=none'],[6,6,'1e4:bilinear=0'],[8,5,'-100:ow=rotw(-100):oh=roth(-100)']] as const){
  const step=parseRotateOptions(options,false),configuration=configureRotate(step,{format,width,height},'darwin-arm64'),input=frame(format,width,height,width+height+format.length);
  const angle=Function(`const PI=Math.PI;return (${step.angle});`)() as number,actual=rotateVideoFrame(input,configuration,angle,{maxFrameBytes:1<<20});
  const expected=naive(input,angle,configuration.width,configuration.height,step.bilinear,steps[format]!,format==='yuv420p'||format==='yuva420p',step.fill?black[format]!:null);
  expect(actual.width).toBe(configuration.width);expect(actual.height).toBe(configuration.height);expect(actual.pts).toEqual(input.pts);
  expect(Buffer.concat(actual.planes),`${format}/${width}x${height}/${options}`).toEqual(Buffer.from(expected));count++;
 }
 expect(count).toBe(11*12);
});
it('fills full range for legacy JPEG-range frames and only fills under the early return',()=>{
 const input=frame('yuv420p',4,4),full={...input,metadata:{colorRange:2}},step=parseRotateOptions('PI/4:ow=12:oh=12',false),configuration=configureRotate(step,{format:'yuv420p',width:4,height:4},'darwin-arm64');
 expect([...rotateVideoFrame(input,configuration,Math.PI/4,{maxFrameBytes:1<<10}).planes[0]!.subarray(0,1)]).toEqual([16]);expect([...rotateVideoFrame(full,configuration,Math.PI/4,{maxFrameBytes:1<<10}).planes[0]!.subarray(0,1)]).toEqual([0]);
 const jpeg=configureRotate(step,{format:'yuvj420p',width:4,height:4},'darwin-arm64');expect([...rotateVideoFrame(input,jpeg,Math.PI/4,{maxFrameBytes:1<<10}).planes[0]!.subarray(0,1)]).toEqual([0]);
 const early=configureRotate(parseRotateOptions('1:oh=-5:c=red',false),{format:'rgba',width:3,height:2},'darwin-arm64'),filled=rotateVideoFrame(frame('rgba',3,2),early,1,{maxFrameBytes:64});
 expect([...filled.planes[0]!]).toEqual(Array.from({length:6},()=>[255,0,0,255]).flat());
 const none=configureRotate(parseRotateOptions('1:oh=-5:c=none',false),{format:'gray',width:3,height:2},'darwin-arm64');expect([...rotateVideoFrame(frame('gray',3,2),none,1,{maxFrameBytes:64}).planes[0]!]).toEqual([0,0,0,0,0,0]);
});
it('rejects mismatched frames, budgets, malformed storage and cancellation explicitly',()=>{
 const configuration=configureRotate(parseRotateOptions('PI/6',false),{format:'rgba',width:3,height:2},'darwin-arm64'),src=frame('rgba',3,2);
 expect(()=>rotateVideoFrame(frame('rgba',2,2),configuration,0.5,{maxFrameBytes:64})).toThrow('configured input link');expect(()=>rotateVideoFrame(frame('bgra',3,2),configuration,0.5,{maxFrameBytes:64})).toThrow('configured input link');
 expect(()=>rotateVideoFrame(src,configuration,0.5,{maxFrameBytes:5})).toThrow('allocation limit');expect(()=>rotateVideoFrame({...src,planes:[]},configuration,0.5,{maxFrameBytes:64})).toThrow('plane count');
 expect(()=>rotateVideoFrame({...src,linesizes:[1]},configuration,0.5,{maxFrameBytes:64})).toThrow('stride or storage');expect(()=>rotateVideoFrame({...src,pts:{value:0n,timeBase:{num:0n,den:1n}}},configuration,0.5,{maxFrameBytes:64})).toThrow('time base');
 const controller=new AbortController();controller.abort(new Error('stop'));expect(()=>rotateVideoFrame(src,configuration,0.5,{maxFrameBytes:64,signal:controller.signal})).toThrow('stop');
});
it('plans rotate on every path, refuses frame-varying angles on the scoped paths and refuses runtime commands',async()=>{
 const plan=compileVideoFilterChain('rotate=PI/2:ow=ih:oh=iw,hflip').plan('yuv420p',8,6);expect(plan.stages.map(stage=>[stage.operation??'scale',stage.width,stage.height])).toEqual([['rotate',6,8],['hflip',6,8]]);expect(plan.stateBytes).toBe(0);expect(plan.checkpointable).toBe(true);
 expect(rotateOperator.stateful!(parseRotateOptions('PI/6',false))).toBe(false);expect(rotateOperator.stateful!(parseRotateOptions('t*0.5',false))).toBe(true);expect(rotateOperator.stateful!(parseRotateOptions('st(0,ld(0)+1)',false))).toBe(true);
 expect(compileVideoFilterChain('rotate').plan('yuv422p',8,6).stages.map(stage=>[stage.operation??'scale',stage.pixelFormat])).toEqual([['scale','yuv444p'],['rotate','yuv444p']]);
 expect(compileVideoFilterGraph('[0:v]rotate=1:ow=10[o]').plan({format:'rgba',width:8,height:6},[null]).negotiated.nodes[0]!.inputs[0]!.format).toBe('rgba');
 expect(()=>compileVideoFilterChain('rotate=t').plan('yuv420p',8,6)).toThrow('actor and timed paths only');expect(()=>compileVideoFilterGraph('[0:v]rotate=n[o]').plan({format:'rgba',width:8,height:6},[null])).toThrow('actor and timed paths only');
 expect(()=>compileVideoFilterChain('rotate=foo').plan('yuv420p',8,6)).toThrow('angle expression');
 const actors=createFrameActors('rotate=n*PI/2:ow=8:oh=8',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'gray',width:8,height:8}}]});
 try{for(const [command,argument]of [['angle','1'],['a','PI'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('rotate',command,argument),command).toThrow('rotate runtime commands are not implemented');
  const source=frame('gray',8,8,5);for(let n=0;n<2;n++)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:{...source,pts:{value:BigInt(n),timeBase:{num:1n,den:25n}}}});actors.endInput(0,-541478725,2n);
  const outputs:VideoFrameData[]=[];for(let attempt=0;attempt<8;attempt++){const result=await actors.readFrame(0);if(result.code!==0)break;outputs.push(result.event!.frame);}
  // n=0 copies the frame through simple_rotate; n=1 is the quarter turn of an 8x8 square.
  expect(outputs.length).toBe(2);expect([...outputs[0]!.planes[0]!]).toEqual([...naive(source,0,8,8,true,[1],false,[[0]])]);expect([...outputs[1]!.planes[0]!]).toEqual([...naive(source,Math.PI/2,8,8,true,[1],false,[[0]])]);
 }finally{actors.dispose();}
});
