import {expect,it} from 'vitest';
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import {configureLut,lutExecutableFormats,lutNumericProfile,lutPixelFormats,lutVideoFrame,parseLutOptions} from '../../packages/avfilter/src/video-ops/lut.js';
import type {LutStep} from '../../packages/avfilter/src/video-ops/lut.js';
import {VideoFilterParseError} from '../../packages/avfilter/src/video-ops/descriptor.js';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
const frame=(pixelFormat:string,width:number,height:number,seed=7):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);for(let i=0;i<data.length;i++)data[i]=(i*37+index*91+seed)&255;return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}};
};
/** Independent restatement of the scoped vf_lut.c semantics for a few closed-form expressions: per colour, bounds from the YUV switch
 * (16/235, 16/240, alpha 0/255) or 0/255, the entry av_clip((int)res,0,255), comp = ff_fill_rgba_map(colour) on RGB. */
type Closed=(val:number,clipval:number,negval:number,min:number,max:number,w:number,h:number)=>number;
const gamma=(g:number):Closed=>(_v,clipval,_n,min,max)=>fusedMultiplyAdd(Math.pow((clipval-min)/(max-min),g),max-min,min,53);
const gamma709=(g:number):Closed=>(_v,clipval,_n,min,max)=>{const level=(clipval-min)/(max-min),curve=level<0.018?4.5*level:fusedMultiplyAdd(Math.pow(level,1/g),1.099,-0.099,53);return fusedMultiplyAdd(curve,max-min,min,53);};
const maps:Record<string,readonly number[]>={rgb24:[0,1,2],bgr24:[2,1,0],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0],gbrp:[2,0,1]};
function naive(input:VideoFrameData,closed:readonly Closed[]):Uint8Array{
 const layout=pixelLayout(input.pixelFormat,input.width,input.height),yuv=input.pixelFormat.startsWith('yuv'),map=maps[input.pixelFormat];
 const components=input.pixelFormat==='gray'?1:['rgba','bgra','argb','abgr','yuva420p'].includes(input.pixelFormat)?4:3,tables=[0,1,2,3].map(()=>new Uint8Array(256));
 for(let color=0;color<components;color++){
  const min=yuv?[16,16,16,0][color]!:0,max=yuv?[235,240,240,255][color]!:255,comp=map?map[color]!:color;
  for(let val=0;val<256;val++){const clipval=Math.min(Math.max(val,min),max),negval=Math.min(Math.max(min+max-val,min),max),res=closed[color]!(val,clipval,negval,min,max,input.width,input.height);tables[comp]![val]=Math.min(Math.max(Math.trunc(res),0),255);}
 }
 const out=new Uint8Array(layout.bytes),packed=Boolean(map)&&input.pixelFormat!=='gbrp';
 layout.planes.forEach((plane,index)=>{const step=packed?plane.rowBytes/input.width:1;for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)out[plane.offset+y*plane.rowBytes+x]=tables[packed?x%step:index]![input.planes[index]![y*input.linesizes[index]!+x]!]!;});
 return out;
}
const step=(name:'lut'|'lutyuv'|'lutrgb',options:string|null)=>parseLutOptions(name,options);
it('applies the tables like an independent restatement on every executable format, stride and closed-form expression',()=>{
 const negval:Closed=(_v,_c,n)=>n,scaled:Closed=(_v,c)=>c*2,offset:Closed=(v,_c,_n,_min,_max,w)=>v/2+w,height:Closed=(v,_c,_n,_min,_max,_w,h)=>v/2+h;
 const cases:readonly [string,readonly Closed[]][]=[['c0=negval:c1=negval:c2=negval:c3=negval',[negval,negval,negval,negval]],['c0=clipval*2:c1=val/2+w:c2=val/2+h:c3=negval',[scaled,offset,height,negval]],
  ['c0=gammaval(0.5):c1=gammaval(2.2):c2=gammaval709(0.45):c3=gammaval709(2.2)',[gamma(0.5),gamma(2.2),gamma709(0.45),gamma709(2.2)]],['',[(_v,c)=>c,(_v,c)=>c,(_v,c)=>c,(_v,c)=>c]]];
 let checked=0;
 for(const format of lutExecutableFormats.lut)for(const [width,height]of [[7,5],[1,1]] as const)for(const [options,closed]of cases){
  const input=frame(format,width,height,width*height),output=lutVideoFrame(input,step('lut',options||null),{maxFrameBytes:1<<20});
  expect(Buffer.concat(output.planes),`${format}/${width}x${height}/${options}`).toEqual(Buffer.from(naive(input,closed)));
  expect(output.linesizes).toEqual(pixelLayout(format,width,height).planes.map(plane=>plane.rowBytes));expect(output.pts).toEqual(input.pts);expect(output.pts).not.toBe(input.pts);checked++;
 }
 expect(checked).toBe(12*2*4);
 // lutrgb and lutyuv configure exactly as lut on their formats.
 for(const format of lutExecutableFormats.lutrgb)expect(lutVideoFrame(frame(format,5,3),step('lutrgb','r=negval:b=gammaval(0.5)'),{maxFrameBytes:1<<16}).planes).toEqual(lutVideoFrame(frame(format,5,3),step('lut','r=negval:b=gammaval(0.5)'),{maxFrameBytes:1<<16}).planes);
 for(const format of lutExecutableFormats.lutyuv)expect(lutVideoFrame(frame(format,5,3),step('lutyuv','y=negval:v=gammaval709(0.45)'),{maxFrameBytes:1<<16}).planes).toEqual(lutVideoFrame(frame(format,5,3),step('lut','y=negval:v=gammaval709(0.45)'),{maxFrameBytes:1<<16}).planes);
},60000);
it('parses lut options with the shorthand order, aliases, last-wins overrides and Native statuses',()=>{
 expect(step('lut',null).expressions).toEqual(['clipval','clipval','clipval','clipval']);
 // Every option is a shorthand slot (no two neighbours share an offset): the fifth positional value is y and overrides c0.
 expect(step('lut','1:2:3:4:200').expressions).toEqual(['200','2','3','4']);
 expect(step('lut','a:b:c:d:e:f:g:h:i:j:k').expressions).toEqual(['h','i','j','k']);
 expect(step('lutyuv','y=negval:c0=val:u= 3 ').expressions).toEqual(['val','3','clipval','clipval']);
 expect(step('lutrgb','r=1:g=2:b=3:a=4:c0=5').expressions).toEqual(['5','2','3','4']);
 const fails=(name:'lut'|'lutyuv'|'lutrgb',options:string,message:string,exitCode:number)=>{try{step(name,options);throw new Error('accepted '+options);}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);expect((error as VideoFilterParseError).message).toBe(message);expect((error as VideoFilterParseError).exitCode).toBe(exitCode);}};
 fails('lut','foo=1',"Error applying option 'foo' to filter 'lut': Option not found",8);
 fails('lutrgb','c0=val:=3',"Error applying option '' to filter 'lutrgb': Option not found",8);
 fails('lutyuv','1:2:3:4:5:6:7:8:9:10:11:12',"No option name near '12'",234);
 fails('lut','c0=val:1',"No option name near '1'",234);
 // Native's own option errors win over the refusals, which exit 1.
 fails('lut','enable=1:foo=2',"Error applying option 'foo' to filter 'lut': Option not found",8);
 fails('lut','enable=1','lut timeline (enable) is not implemented',1);fails('lutyuv','threads=2','lutyuv generic option threads is not implemented',1);
 fails('lutrgb','/r=file','lutrgb option /r (loading the value from a file) is not implemented',1);fails('lut',"c0='val'",'Quoted or escaped lut options are not implemented',1);
});
it('configures like config_props: comp/colour quirks, every val to 65535, state, bounds and refusals',()=>{
 const error=(run:()=>unknown)=>{try{run();}catch(caught){return caught as VideoFilterParseError;}throw new Error('configured');};
 const parse=(name:'lut'|'lutyuv'|'lutrgb',options:string,format:string)=>error(()=>configureLut(step(name,options),format,4,4));
 expect(parse('lutrgb','r=foo:g=bar','bgra').message).toBe("Error when parsing the expression 'clipval' for the component 2 and color 0.");
 expect(parse('lutrgb','r=foo:g=bar','argb').message).toBe("Error when parsing the expression 'bar' for the component 1 and color 0.");
 expect(parse('lutrgb','b=foo','gbrp').message).toBe("Error when parsing the expression 'clipval' for the component 1 and color 2.");
 expect(parse('lut','c1=clip(val)','yuv420p').message).toBe("Error when parsing the expression 'clip(val)' for the component 1 and color 1.");
 expect(parse('lut','c0=','gray').exitCode).toBe(234);
 expect(parse('lutyuv','u=sqrt(255-val)','yuv444p').message).toBe("Error when evaluating the expression 'sqrt(255-val)' for the value 256 for the component 1.");
 expect(parse('lutrgb','a=log(val-300)','abgr').message).toBe("Error when evaluating the expression 'log(val-300)' for the value 0 for the component 0.");
 // A colour's evaluation precedes the next colour's parse; c3 is never parsed on three-component formats.
 expect(parse('lut','c0=sqrt(-1):c1=foo','yuv420p').message).toContain("evaluating the expression 'sqrt(-1)'");
 expect(configureLut(step('lut','c3=foo'),'rgb24',4,4).tables[0]![200]).toBe(200);
 // Expression state persists across the 65536 evaluations of one colour and restarts for the next.
 const state=configureLut(step('lut',"c0=st(0,ld(0)+3):c1=st(0,ld(0)+3)"),'yuv444p',4,4);
 expect([...state.tables[0]!.subarray(0,4)]).toEqual([3,6,9,12]);expect([...state.tables[1]!.subarray(0,4)]).toEqual([3,6,9,12]);
 // -inf converts to INT_MIN on both platforms (0); +inf or 2^31 and above differ between cvttsd2si and fcvtzs and are refused.
 expect(configureLut(step('lut','c0=-1/0:c1=val*1e6:c2=-val*1e6'),'yuv444p',4,4).tables.slice(0,3).map(table=>table[100])).toEqual([0,255,0]);
 for(const options of ['c0=1/0','c0=val*1e10','c2=2147483648'])expect(parse('lut',options,'yuv444p').message).toContain('whose int conversion is platform dependent');
 expect(configureLut(step('lut','c0=2147483647.9'),'gray',4,4).tables[0]![0]).toBe(255);
 // Refusals: legacy links, unexecutable formats, loops and the evaluator's bounds.
 for(const [format,options,message]of [['yuvj420p','c0=val','legacy yuvj420p'],['yuva444p','c0=val','pixel format yuva444p is not implemented'],['gbrap','c0=val','pixel format gbrap is not implemented'],
  ['yuv420p',"c0=while(0,1)",'while, taylor or root'],['yuv420p','c0=root(val-ld(0),255)','while, taylor or root'],['yuv420p','c0='+'1+'.repeat(130)+'1','longer than 256'],['yuv420p','c0='+'('.repeat(40)+'1'+')'.repeat(40),"evaluator's bounds"]] as const){
  const caught=parse('lut',options,format);expect(caught.message,options).toContain(message);expect(caught.exitCode,options).toBe(1);expect(caught.diagnostic).toBe('unsupported-filter');
 }
 expect(parse('lutyuv','y=val','rgb24').message).toContain('lutyuv pixel format rgb24 is not implemented');expect(parse('lutrgb','r=val','yuv420p').message).toContain('lutrgb pixel format yuv420p is not implemented');
 // w and h are the configured input size.
 expect(configureLut(step('lut','c0=w*10+h'),'gray',7,3).tables[0]![0]).toBe(73);
});
it('looks up gammaval and gammaval709 after the built-in names and multiplies their results by the sign',()=>{
 const run=(text:string,value:number)=>compileExpression(text,{numericProfile:'linux-x64',constants:['v'],functions1:{twice:x=>2*x,clip:()=>99}})(Float64Array.of(value));
 expect(run('twice(v)+1',3)).toBe(7);expect(run('-twice(v)',3)).toBe(-6);expect(run('clip(v,0,2)',3)).toBe(2);
 expect(()=>run('clip(v)',3)).toThrow();expect(()=>run('thrice(v)',3)).toThrow();expect(()=>run('twice(v,1)',3)).toThrow();
 expect(()=>compileExpression('1',{numericProfile:'linux-x64',functions1:{'bad name':x=>x}})).toThrow('Expression unary functions exceed bound');
});
it('rejects malformed storage, budgets and cancellation, and caches tables per configured link',()=>{
 const settings:LutStep=step('lut','c0=negval');
 const input=frame('rgb24',4,3);
 expect(()=>lutVideoFrame({...input,linesizes:[11]},settings,{maxFrameBytes:1<<16})).toThrow('Invalid lut plane stride or storage');
 expect(()=>lutVideoFrame({...input,planes:[input.planes[0]!.subarray(0,20)]},settings,{maxFrameBytes:1<<16})).toThrow('Invalid lut plane stride or storage');
 expect(()=>lutVideoFrame(input,settings,{maxFrameBytes:35})).toThrow('Lut frame exceeds allocation limit');
 expect(()=>lutVideoFrame({...input,planes:[...input.planes,input.planes[0]!]},settings,{maxFrameBytes:1<<16})).toThrow('Invalid lut plane count');
 expect(()=>lutVideoFrame({...input,pts:{value:1n,timeBase:{num:0n,den:1n}}},settings,{maxFrameBytes:1<<16})).toThrow('Invalid lut timestamp time base');
 const controller=new AbortController();controller.abort();expect(()=>lutVideoFrame(input,settings,{maxFrameBytes:1<<16,signal:controller.signal})).toThrow();
 expect(()=>configureLut({name:'lut',expressions:['val','val','val']} as never,'gray',4,4)).toThrow('Invalid lut settings');
 const first=lutVideoFrame(input,settings,{maxFrameBytes:1<<16}),second=lutVideoFrame(input,settings,{maxFrameBytes:1<<16});expect(second.planes).toEqual(first.planes);expect(second.planes[0]).not.toBe(first.planes[0]);
});
it('declares Native lists, plans on every path and refuses runtime commands',()=>{
 expect(lutPixelFormats.lutyuv.slice(0,13)).toEqual('yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva420p yuva422p yuva444p yuvj444p yuvj422p yuvj420p yuvj440p'.split(' '));
 expect(lutPixelFormats.lut.slice(0,6)).toEqual('argb rgba abgr bgra rgb24 bgr24'.split(' '));expect(lutPixelFormats.lut.slice(-6)).toEqual('gray gray9le gray10le gray12le gray14le gray16le'.split(' '));
 expect(lutPixelFormats.lut).toHaveLength(18+33+6);expect(lutExecutableFormats).toEqual({lutyuv:['yuv422p','yuv444p','yuv420p','yuva420p'].sort((a,b)=>lutPixelFormats.lutyuv.indexOf(a)-lutPixelFormats.lutyuv.indexOf(b)),lutrgb:['argb','rgba','abgr','bgra','rgb24','bgr24','gbrp'],lut:['argb','rgba','abgr','bgra','rgb24','bgr24','gbrp','yuv444p','yuv422p','yuv420p','yuva420p','gray']});
 for(const name of ['lut','lutyuv','lutrgb']){const op=videoOperator(name)!;expect(op.role).toBe('frame');expect(op.refusesCommands).toBe(true);expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(op.jpegSiblings).toBeUndefined();}
 expect(compileVideoFilterChain('lutrgb=r=negval').plan('yuv420p',4,4).pixelFormat).toBe('rgb24');
 expect(compileVideoFilterGraph('[0:v]lutyuv=y=negval[o]').plan({format:'rgb24',width:4,height:4},[null],{arithmetic:'scalar'}).apply(frame('rgb24',4,4),{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<22})[0]!.pixelFormat).toBe('yuv444p');
 expect(()=>compileVideoFilterChain('lut=c0=foo').plan('gray',4,4)).toThrow("Error when parsing the expression 'foo' for the component 0 and color 0.");
 expect(()=>compileVideoFilterChain('lut').plan('yuvj420p',4,4)).toThrow('lut on the legacy yuvj420p format');
});
it('builds the tables with the run profile: saturating fcvtzs on darwin-arm64, cvttsd2si (index 0, INT64_MIN) on linux-x64',()=>{
 // Independent restatement of the two conversions: arm64 truncates and saturates (index min(9, trunc), int64 clamp); x86-64 gives
 // INT_MIN (index 0 after the clamp) and INT64_MIN for anything out of range.
 const index=(value:number,arm:boolean)=>arm?Math.max(0,Math.min(9,Math.trunc(value))):value>=2147483648||value< -2147483648||!Number.isFinite(value)?0:Math.max(0,Math.min(9,Math.trunc(value)));
 const bitor=(value:number,arm:boolean)=>arm?(value>=2**63?(1n<<63n)-1n:BigInt(Math.trunc(value))):(value>=2**63?-(1n<<63n):BigInt(Math.trunc(value)));
 expect([lutNumericProfile('x86_64'),lutNumericProfile('aarch64'),lutNumericProfile('scalar'),lutNumericProfile(undefined)]).toEqual(['linux-x64','darwin-arm64','darwin-arm64','darwin-arm64']);
 for(const profile of ['darwin-arm64','linux-x64'] as const){
  const arm=profile==='darwin-arm64',vars=new Float64Array(10);vars[index(1e10,arm)]=77;
  const tables=configureLut(step('lut',"c0=st(1e10,77);ld(9):c1=st(1e10,77);ld(0):c2=bitor(1e19,0)/1e17+100"),'rgb24',4,4,profile).tables;
  const expected=[vars[9]!,vars[0]!,Math.min(255,Math.max(0,Math.trunc(Number(bitor(1e19,arm))/1e17+100)))];
  expect([tables[0]![17],tables[1]![17],tables[2]![17]],profile).toEqual(expected);
 }
 // frame follows the run's arithmetic, a stamped step wins, and the linear planner forwards its negotiated arithmetic.
 const s=step('lut',"c0=st(1e10,77);ld(9)"),input=frame('gray',4,4);
 expect(lutVideoFrame(input,s,{maxFrameBytes:1<<16,arithmetic:'aarch64'}).planes[0]![0]).toBe(77);
 expect(lutVideoFrame(input,s,{maxFrameBytes:1<<16,arithmetic:'x86_64'}).planes[0]![0]).toBe(0);
 expect(lutVideoFrame(input,{...s,numericProfile:'linux-x64'},{maxFrameBytes:1<<16,arithmetic:'aarch64'}).planes[0]![0]).toBe(0);
 for(const [arithmetic,value]of [['aarch64',77],['scalar',77],['x86_64',0]] as const){
  const plan=compileVideoFilterChain("lut=c0='st(1e10,77);ld(9)'").plan('gray',4,4,{arithmetic});
  expect(plan.apply(input,{maxFrameBytes:1<<16,maxStateBytes:plan.stateBytes}).planes[0]![0],arithmetic).toBe(value);
 }
 const shape=videoOperator('lut')!.timedGeometry!(s as never,{input:{format:'gray',width:4,height:4},inputs:[],outputFormat:null,numericProfile:'linux-x64',upstream:[]});
 expect((shape.step as LutStep).numericProfile).toBe('linux-x64');expect(s.numericProfile).toBeUndefined();
 expect(()=>configureLut(s,'gray',4,4,'other' as never)).toThrow('Invalid lut numeric profile');
});
