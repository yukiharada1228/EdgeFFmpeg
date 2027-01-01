import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {checkJoinClock,compileMultiInputVideoFilterGraph,planTimedVideoGraph,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoRateOutput} from '@edge-ffmpeg/avfilter';
import {blendJoinSync,blendOperator,parseBlendOptions,parseTblendOptions,tblendOperator} from '../../packages/avfilter/src/video-ops/blend.js';
import {blendHostCosf,blendKernel,blendKernels,blendModeConstants,blendModes,blendVideoFrames} from '../../packages/avfilter/src/video-blend.js';
import type {BlendComponent,BlendMode} from '../../packages/avfilter/src/video-blend.js';
import {createTblendConverter} from '../../packages/avfilter/src/video-tblend.js';
/** A frame with padded strides and a deterministic pattern that includes 0, 128 and 255. */
const frame=(pixelFormat:string,width:number,height:number,seed:number,pts=7n):VideoFrameData=>{
 let state=seed*2654435761>>>0;const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*3+seed)%5),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[i]=i%7===0?0:i%7===3?255:i%7===5?128:state>>>24;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{colorRange:seed%2?'pc':'tv'}};
};
/**
 * Independent restatement of one output sample of blend_modes.c at DEPTH 8 from the C source: integer EXPR with C
 * truncating division, the contracted float top + (EXPR - top) * opacity through the exact software FMA, normal's
 * top * opacity + bottom * (1 - opacity) with the bottom product rounded first, conversion by truncation keeping the low
 * byte, except that the 16-pixel vector loop of bleach saturates negative results to 0.
 */
function naiveSample(mode:BlendMode,opacity:number,A:number,B:number,x:number,width:number):number{
 const M=255,H=128,q=(a:number,b:number)=>(a-a%b)/b,clip=(v:number)=>Math.min(255,Math.max(0,v)),F=Math.fround;
 const burn=(a:number,b:number)=>a===0?a:Math.max(0,M-q((M-b)*256,a)),dodge=(a:number,b:number)=>a===M?a:Math.min(M,q(b*256,M-a));
 const even=(v:number)=>{const r=Math.round(v);return Math.abs(v-Math.trunc(v))===0.5&&r%2?r-1:r;};
 if(opacity===0&&mode!=='normal')return A;
 if(mode==='normal'){if(opacity===1)return A;if(opacity===0)return B;const o=F(opacity);return Math.trunc(F(fusedMultiplyAdd(A,o,F(B*F(1-o)),24)))&255;}
 let E:number;
 switch(mode){
  case 'addition':E=Math.min(M,A+B);break;case 'grainmerge':E=clip(A+B-H);break;case 'multiply':E=q(A*B,M);break;
  case 'multiply128':E=clip(Math.trunc(((A-H)*B)/32+H));break;case 'negation':E=M-Math.abs(M-A-B);break;case 'extremity':E=Math.abs(M-A-B);break;
  case 'grainextract':E=clip(H+A-B);break;case 'screen':E=M-q((M-A)*(M-B),M);break;
  case 'overlay':E=A<H?2*q(A*B,M):M-2*q((M-A)*(M-B),M);break;case 'hardlight':E=B<H?2*q(B*A,M):M-2*q((M-B)*(M-A),M);break;
  case 'hardmix':E=A<M-B?0:M;break;case 'heat':E=A===0?0:M-Math.min(q((M-B)*(M-B),A),M);break;case 'freeze':E=B===0?0:M-Math.min(q((M-A)*(M-A),B),M);break;
  case 'divide':E=clip(B===0?M:q(M*A,B));break;case 'dodge':E=dodge(A,B);break;case 'burn':E=burn(A,B);break;
  case 'softlight':E=clip(q(A*A,M)+2*q(B*q(A*(M-A),M),M));break;case 'exclusion':E=A+B-q(2*A*B,M);break;
  case 'pinlight':E=B<H?Math.min(A,2*B):Math.max(A,2*(B-H));break;case 'phoenix':E=Math.min(A,B)-Math.max(A,B)+M;break;
  case 'reflect':E=B===M?B:Math.min(M,q(A*A,M-B));break;case 'glow':E=A===M?A:Math.min(M,q(B*B,M-A));break;
  case 'vividlight':E=A<H?burn(2*A,B):dodge(2*(A-H),B);break;case 'linearlight':E=clip(B<H?B+2*A-M:B+2*(A-H));break;
  case 'softdifference':E=clip(A>B?(B===M?0:q((A-B)*M,M-B)):(B===0?0:q((B-A)*M,B)));break;
  case 'bleach':E=(M-B)+(M-A)-M;break;case 'stain':E=2*M-A-B;break;
  case 'interpolate':E=even(F(F(M*F(F(2-blendHostCosf[A]!)-blendHostCosf[B]!))*0.25));break;
  case 'hardoverlay':E=A===M?M:Math.min(M,(A>H?q(M*B,2*M-2*A):0)+(A<=H?q(2*A*B,M):0));break;
  case 'average':E=q(A+B,2);break;case 'subtract':E=Math.max(0,A-B);break;case 'difference':E=Math.abs(A-B);break;
  case 'darken':E=Math.min(A,B);break;case 'lighten':E=Math.max(A,B);break;case 'and':E=A&B;break;case 'or':E=A|B;break;case 'xor':E=A^B;break;
  case 'geometric':E=even(F(Math.sqrt(A*B)));break;case 'harmonic':E=A===0&&B===0?0:q(2*A*B,A+B);break;
 }
 const value=Math.trunc(F(fusedMultiplyAdd(E-A,F(opacity),A,24)));
 return mode==='bleach'&&width>=16&&x<(width&~15)&&value<0?0:((value%256)+256)%256;
}
const naiveFrame=(top:VideoFrameData,bottom:VideoFrameData,components:readonly BlendComponent[])=>{
 const layout=pixelLayout(top.pixelFormat,top.width,top.height),out:number[]=[];
 for(const [p,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)out.push(naiveSample(components[p]!.mode,components[p]!.opacity,top.planes[p]![y*top.linesizes[p]!+x]!,bottom.planes[p]![y*bottom.linesizes[p]!+x]!,x,plane.rowBytes));
 return out;
};
const tight=(f:VideoFrameData)=>{const layout=pixelLayout(f.pixelFormat,f.width,f.height);return layout.planes.flatMap((plane,p)=>Array.from({length:plane.height},(_,y)=>Array.from(f.planes[p]!.subarray(y*f.linesizes[p]!,y*f.linesizes[p]!+plane.rowBytes))).flat());};

it('blends every mode on every storage format like the independent restatement, with padded strides and the vector boundary',()=>{
 const opacities=[1,0.5,0.3,0.999,0.001,0,1e-9];let count=0;
 for(const [format,width,height]of [['yuv420p',37,5],['yuv422p',9,3],['yuv444p',17,2],['yuva420p',33,3],['gray',20,4],['gbrp',5,2]] as const)for(const [m,mode]of blendModes.entries()){
  const components=[0,1,2,3].map(c=>({mode:blendModes[(m+c*11)%blendModes.length]!,opacity:opacities[(m+c)%opacities.length]!})) as unknown as readonly [BlendComponent,BlendComponent,BlendComponent,BlendComponent];
  const top=frame(format,width,height,m+1),bottom=frame(format,width,height,m+101),out=blendVideoFrames(top,bottom,blendKernels(components),{maxFrameBytes:1<<20});
  expect(tight(out),`${format}/${mode}`).toEqual(naiveFrame(top,bottom,components));
  expect(out.pts).toEqual(top.pts);expect(out.metadata).toEqual(top.metadata);expect(out.linesizes).toEqual(pixelLayout(format,width,height).planes.map(plane=>plane.rowBytes));count++;
 }
 expect(count).toBe(6*blendModes.length);
},60000);

it('selects the copy kernels and the bleach saturation exactly where ff_blend_init and the vector loop do',()=>{
 expect(blendKernel({mode:'normal',opacity:1}).kind).toBe('copytop');expect(blendKernel({mode:'normal',opacity:0}).kind).toBe('copybottom');
 expect(blendKernel({mode:'screen',opacity:0}).kind).toBe('copytop');expect(blendKernel({mode:'normal',opacity:0.5}).kind).toBe('table');
 const bleach=blendKernel({mode:'bleach',opacity:1});expect(bleach).toMatchObject({kind:'table',fcvtzu:true});expect(blendKernel({mode:'stain',opacity:1})).toMatchObject({fcvtzu:false});
 // 255 - 250 - 250 = -245: 0 in the first 16 columns, the low byte 11 in the 4-pixel and scalar tails.
 for(const width of [20,15,3]){const solid=(value:number):VideoFrameData=>({width,height:1,pixelFormat:'gray',planes:[new Uint8Array(width).fill(value)],linesizes:[width],pts:null,metadata:{}});
  const out=blendVideoFrames(solid(250),solid(250),blendKernels([{mode:'bleach',opacity:1},{mode:'bleach',opacity:1},{mode:'bleach',opacity:1},{mode:'bleach',opacity:1}]),{maxFrameBytes:64});
  expect(Array.from(out.planes[0]!),String(width)).toEqual(Array.from({length:width},(_,x)=>width>=16&&x<16?0:11));}
 expect(()=>blendKernel({mode:'normal',opacity:2})).toThrow(/Invalid blend component/);
 expect(()=>blendVideoFrames(frame('gray',4,4,1),frame('gray',5,4,2),blendKernels(parseBlendOptions(null).settings.components),{maxFrameBytes:1<<10})).toThrow(/differ/);
 expect(()=>blendVideoFrames(frame('rgb24',4,4,1),frame('rgb24',4,4,2),blendKernels(parseBlendOptions(null).settings.components),{maxFrameBytes:1<<10})).toThrow(/rgb24 is not implemented/);
 expect(()=>blendVideoFrames(frame('gray',64,64,1),frame('gray',64,64,2),blendKernels(parseBlendOptions(null).settings.components),{maxFrameBytes:100})).toThrow(/allocation limit/);
 const controller=new AbortController();controller.abort();expect(()=>blendVideoFrames(frame('gray',4,4,1),frame('gray',4,4,2),blendKernels(parseBlendOptions(null).settings.components),{maxFrameBytes:1<<10,signal:controller.signal})).toThrow();
});

it('parses blend and tblend options in shorthand order with the mode constants, overrides and native statuses',()=>{
 const modes=(text:string|null)=>parseBlendOptions(text).settings.components.map(c=>`${c.mode}@${c.opacity}`);
 expect(modes(null)).toEqual(['normal@1','normal@1','normal@1','normal@1']);
 expect(modes('addition:multiply:screen:bleach:-1:c0_opacity=0.5')).toEqual(['addition@0.5','multiply@1','screen@1','bleach@1']);
 expect(modes('c1_mode=xor:all_mode=difference128:c2_opacity=0.25:all_opacity=0.75')).toEqual(['grainextract@0.75','grainextract@0.75','grainextract@0.75','grainextract@0.75']);
 expect(modes('all_mode=1+2:all_opacity=1:c3_opacity=0')).toEqual(['average@1','average@1','average@1','average@0']);
 expect(modes('addition128:2.5:3.5:0.5')).toEqual(['grainmerge@1','and@1','burn@1','normal@1']);
 expect(Object.keys(blendModeConstants)).toHaveLength(42);expect(blendModeConstants.hardoverlay).toBe(39);expect(blendModeConstants.difference128).toBe(blendModeConstants.grainextract);
 expect(parseBlendOptions('eof_action=endall:shortest=yes:repeatlast=0:ts_sync_mode=default')).toMatchObject({eofAction:'endall',shortest:true,repeatlast:false});
 expect(parseTblendOptions('all_mode=glow').settings.components[2]).toEqual({mode:'glow',opacity:1});
 const fails=(fn:()=>unknown,code:number,pattern:RegExp)=>{try{fn();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).exitCode,String(pattern)).toBe(code);expect((error as Error).message).toMatch(pattern);return;}throw new Error('accepted '+String(pattern));};
 fails(()=>parseBlendOptions('c0_mode=foo'),234,/Unable to parse "c0_mode" option value "foo"/);fails(()=>parseBlendOptions('all_mode=40'),222,/'all_mode' to filter 'blend': Result too large/);
 fails(()=>parseBlendOptions('c0_mode=-1'),222,/Result too large/);fails(()=>parseBlendOptions('c1_opacity=1.5'),222,/'c1_opacity'/);fails(()=>parseBlendOptions('all_opacity=0/0'),234,/Unable to parse/);
 fails(()=>parseBlendOptions('foo=1'),8,/Option not found/);fails(()=>parseBlendOptions('shortest=2'),234,/as boolean/);fails(()=>parseBlendOptions('eof_action=3'),222,/eof_action/);
 fails(()=>parseTblendOptions('eof_action=pass'),8,/'eof_action' to filter 'tblend': Option not found/);fails(()=>parseTblendOptions('repeatlast=0'),8,/Option not found/);
 fails(()=>parseBlendOptions('a:b:c:d:e:f:g:h:i:j:k:l:m:n:o:p'),234,/No option name near 'p'/);
 for(const [text,pattern]of [['c0_expr=A',/c0_expr/],['all_expr=A',/all_expr/],['enable=1',/timeline/],['ts_sync_mode=nearest',/ts_sync_mode=nearest/],['threads=2',/threads/],["c0_mode='addition'",/Quoted/]] as const)fails(()=>parseBlendOptions(text),1,pattern);
 fails(()=>parseTblendOptions('c2_expr=B'),1,/tblend expressions/);
});

it('configures framesync like ff_framesync_init_dualinput and refuses clocks whose framesync time base is not top\'s',()=>{
 const profile=(text:string|null)=>blendJoinSync(parseBlendOptions(text)).inputs.map(input=>`${input.sync}${input.before}${input.after}`);
 expect(profile(null)).toEqual(['2stopinfinity','1nullinfinity']);expect(profile('shortest=1')).toEqual(['2stopstop','1nullstop']);
 expect(profile('eof_action=endall')).toEqual(['2stopstop','1nullstop']);expect(profile('eof_action=pass')).toEqual(['2stopinfinity','0nullnull']);
 expect(profile('repeatlast=0')).toEqual(['2stopinfinity','0nullnull']);expect(profile('repeatlast=0:shortest=1')).toEqual(['2stopstop','0nullstop']);
 const q=(den:bigint,num=1n)=>({num,den}),sync=blendJoinSync(parseBlendOptions(null)),pass=blendJoinSync(parseBlendOptions('repeatlast=0'));
 expect(sync.clock).toBe('first');
 for(const bases of [[q(25n),q(25n)],[q(50n),q(25n)],[q(30000n,1001n),q(30000n,1001n)],[q(100n),q(20n)]])expect(()=>checkJoinClock(sync,bases),bases.map(base=>`${base.num}/${base.den}`).join(' ')).not.toThrow();
 for(const bases of [[q(25n),q(50n)],[q(25n),q(10n)],[q(30000n,1001n),q(30n)]])expect(()=>checkJoinClock(sync,bases)).toThrow(/time base differs from the top input time base are not implemented/);
 for(const bases of [[q(25n),q(50n)],[q(25n),q(10n)]])expect(()=>checkJoinClock(pass,bases)).not.toThrow();
 // The timed planner and the replay planner refuse before any frame.
 const source=(den:bigint)=>({geometry:{format:'gray',width:4,height:4},timeBase:q(den),frameRate:{num:den,den:1n}});
 expect(()=>planTimedVideoGraph('[0:v][1:v]blend[out]',[source(25n),source(10n)],[null])).toThrow(/time base/);
 expect(()=>planTimedVideoGraph('[0:v][1:v]blend=repeatlast=0[out]',[source(25n),source(10n)],[null])).not.toThrow();
});

it('combines on the graph path, passing top through without a bottom frame, and declares both operators',()=>{
 const plan=compileMultiInputVideoFilterGraph('[0:v][1:v]blend=all_mode=multiply[out]').plan([{format:'yuv420p',width:9,height:7},{format:'yuv420p',width:9,height:7}],[null],{arithmetic:'scalar'});
 const top=frame('yuv420p',9,7,3),bottom=frame('yuv420p',9,7,4),out=plan.applyBatch([top,bottom],{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<24})[0]!;
 expect(tight(out)).toEqual(naiveFrame(top,bottom,[0,1,2,3].map(()=>({mode:'multiply' as const,opacity:1}))));
 const passed=blendOperator.combine!([top,null],parseBlendOptions('all_mode=screen'),{maxFrameBytes:1<<20});expect(tight(passed)).toEqual(tight(top));expect(passed.planes[0]).not.toBe(top.planes[0]);
 expect(videoOperator('blend')).toBe(blendOperator);expect(videoOperator('tblend')).toBe(tblendOperator);
 expect(blendOperator).toMatchObject({role:'join',paths:['graph','stream','actor','timed'],refusesCommands:true});
 expect(tblendOperator).toMatchObject({role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true});
 expect(()=>blendOperator.geometry!(parseBlendOptions(null),[{format:'gray',width:4,height:4},{format:'gray',width:4,height:5}])).toThrow(/do not match/);
 expect(()=>blendOperator.geometry!(parseBlendOptions(null),[{format:'gbrap',width:4,height:4},{format:'gbrap',width:4,height:4}])).toThrow(/gbrap is not implemented/);
 expect(()=>tblendOperator.validate!('yuva444p',parseTblendOptions(null))).toThrow(/tblend in pixel format yuva444p is not implemented/);
});

type Frame={readonly id:number;readonly video:VideoFrameData;readonly duration:bigint};
it('emits each frame after the first blended over its predecessor with its own pts and duration, then the input status',()=>{
 const released:number[]=[],kernels=blendKernels(parseTblendOptions('c0_mode=bleach:c1_mode=difference:c2_mode=difference').settings.components);
 const converter=createTblendConverter<Frame>(kernels,{video:f=>f.video,duration:f=>f.duration,bytes:f=>f.video.planes[0]!.length,release:f=>{released.push(f.id);},maxFrameBytes:1<<20});
 const frames=[0,1,2,3].map(k=>({id:k,video:frame('gray',18,3,k+9,BigInt(3*k)),duration:BigInt(1+k)})),outputs:VideoRateOutput<Frame>[]=[];
 for(const [k,f]of frames.entries()){outputs.push(...converter.push(f,BigInt(3*k)));expect(converter.retainedFrames).toBe(1);}
 const end=converter.end(12n);outputs.push(...end.frames);expect(end.statusPts).toBe(12n);
 expect(outputs.map(output=>[output.pts,output.duration])).toEqual([[3n,2n],[6n,3n],[9n,4n]]);
 for(const [k,output]of outputs.entries())expect(tight(output.generated!)).toEqual(naiveFrame(frames[k+1]!.video,frames[k]!.video,[0,1,2,3].map(c=>({mode:c?'difference' as const:'bleach' as const,opacity:1}))));
 expect(released).toEqual([0,1,2]);converter.dispose();expect(released).toEqual([0,1,2,3]);
 // One frame gives no output; the status timestamp passes through, falling back to the last frame's pts.
 const single=createTblendConverter<Frame>(kernels,{video:f=>f.video,duration:f=>f.duration,maxFrameBytes:1<<20});expect([...single.push(frames[0]!,5n)]).toEqual([]);const done=single.end(null);expect([...done.frames]).toEqual([]);expect(done.statusPts).toBe(5n);
 expect(()=>createTblendConverter<Frame>(kernels,{duration:f=>f.duration,maxFrameBytes:1})).toThrow(/pixel data/);
 expect(()=>createTblendConverter<Frame>(kernels,{video:f=>f.video,duration:f=>f.duration})).toThrow(/allocation bound/);
});
