import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {parsePsnrOptions,createPsnrInstance,parseSsimOptions,createSsimInstance,psnrPixelFormats,ssimPixelFormats,createFrameSyncCore,dualInputFrameSyncLayout,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import type {VideoFilterReport,VideoOperatorDescriptor} from '@edge-ffmpeg/avfilter';
import {formatFixed,log10,metadataValue} from '../../packages/avfilter/src/video-ops/quality-metric.js';
import {validateVideoOperator} from '../../packages/avfilter/src/video-ops/registry.js';
const lcg=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
const frame=(format:string,width:number,height:number,bytes:(index:number)=>number):VideoFrameData=>{const layout=pixelLayout(format,width,height),data=Uint8Array.from({length:layout.bytes},(_,index)=>bytes(index));return {width,height,pixelFormat:format,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:{value:0n,timeBase:{num:1n,den:25n}},metadata:{}};};
const sink=()=>{const logs:string[]=[],stats:string[]=[],report:VideoFilterReport={log(_instance,_level,text){logs.push(text);},openStats:()=>text=>{stats.push(text);}};return {logs,stats,report};};
it('formats like C printf %f and %0.2f with ties to even, inf and nan',()=>{
 // Exact binary ties round to even; everything else rounds to nearest, as glibc and macOS libc print.
 expect([0.125,0.375,0.625,14498.125,2.5,-0.125,1e-7,0,-0].map(value=>formatFixed(value,2))).toEqual(['0.12','0.38','0.62','14498.12','2.50','-0.12','0.00','0.00','-0.00']);
 expect(formatFixed(0.5,0)).toBe('0');expect(formatFixed(1.5,0)).toBe('2');expect(formatFixed(1e22,6)).toBe('10000000000000000000000.000000');
 expect([Infinity,-Infinity,NaN].map(value=>formatFixed(value,6))).toEqual(['inf','-inf','nan']);
 // Away from exact ties, toFixed's nearest choice is the printf result.
 const next=lcg(7);for(let index=0;index<2000;index++){const value=(next()/2**32-0.5)*10**(next()%9);for(const digits of [2,6])if(Math.abs(value*10**digits%1)!==0.5)expect(formatFixed(value,digits)).toBe(value.toFixed(digits));}
 // set_meta narrows to float before "%f".
 expect(metadataValue(7.872006123)).toBe(Math.fround(7.872006123).toFixed(6));
});
it('evaluates log10 correctly rounded: within two ulps of V8 (whose log10 errs up to two), exact at powers of ten',()=>{
 const ulp=(value:number)=>{const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,Math.abs(value));const bits=view.getBigUint64(0);view.setBigUint64(0,bits+1n);return view.getFloat64(0)-Math.abs(value);};
 const next=lcg(11);for(let index=0;index<3000;index++){const x=(next()+1)/2**(next()%40)*(next()%3?1:1e-9);expect(Math.abs(log10(x)-Math.log10(x))).toBeLessThanOrEqual(2*Math.max(ulp(Math.log10(x)),ulp(log10(x))));}
 // Correctly rounded values checked with 50-digit decimal arithmetic; V8 gives 0.2399761187581351 and 0.4567619338701475.
 expect(log10(1.7377052721567452)).toBe(0.23997611875813515);expect(log10(2.862608350813389)).toBe(0.4567619338701476);expect(log10(103.8585537853187)).toBe(2.0164422708160497);
 for(let power=-20;power<=20;power++)expect(log10(Number(`1e${power}`))).toBe(power);
 expect([log10(0),log10(Infinity),Number.isNaN(log10(-1)),log10(1)]).toEqual([-Infinity,Infinity,true,0]);
});
it('parses psnr and ssim options: defaults, positionals without the f alias, framesync children and Native refusals',()=>{
 expect(parsePsnrOptions(null)).toEqual({name:'psnr',statsFile:null,statsVersion:1,outputMax:false,shortest:false,frameSync:{eofAction:'repeat',shortest:false,repeatlast:true,tsSyncMode:'default'}});
 expect(parsePsnrOptions('/s.txt:2:1')).toMatchObject({statsFile:'/s.txt',statsVersion:2,outputMax:true});
 expect(parsePsnrOptions('f=/a:eof_action=endall:repeatlast=0:ts_sync_mode=nearest:shortest=true')).toMatchObject({statsFile:'/a',shortest:true,frameSync:{eofAction:'endall',repeatlast:false,tsSyncMode:'nearest',shortest:true}});
 expect(parsePsnrOptions('eof_action=2').frameSync.eofAction).toBe('pass');expect(parsePsnrOptions('output_max=1').outputMax).toBe(true);
 expect(parseSsimOptions('/x:shortest=1')).toEqual({name:'ssim',statsFile:'/x',shortest:true,frameSync:{eofAction:'repeat',shortest:true,repeatlast:true,tsSyncMode:'default'}});
 const failure=(run:()=>unknown)=>{try{run();}catch(error){expect(error).toBeInstanceOf(VideoFilterParseError);return [(error as VideoFilterParseError).exitCode,(error as Error).message] as const;}throw new Error('accepted');};
 expect(failure(()=>parsePsnrOptions('stats_version=3'))[0]).toBe(222);expect(failure(()=>parsePsnrOptions('x:1:0:9'))).toEqual([234,"No option name near '9'"]);
 expect(failure(()=>parsePsnrOptions('stats_file=a:output_max=1'))).toEqual([234,'stats_add_max was specified but stats_version < 2.']);expect(parsePsnrOptions('output_max=1').statsFile).toBeNull();
 expect(failure(()=>parseSsimOptions('a:b'))).toEqual([234,"No option name near 'b'"]);expect(failure(()=>parseSsimOptions('stats_version=2'))[0]).toBe(8);
 expect(failure(()=>parseSsimOptions('ts_sync_mode=2'))[0]).toBe(222);expect(failure(()=>parsePsnrOptions('eof_action=foo'))[0]).toBe(234);expect(failure(()=>parsePsnrOptions('enable=1'))[1]).toMatch(/timeline/);
});
it('normalizes framesync options as ff_framesync_configure does for dual inputs',()=>{
 const layout=(eofAction:'repeat'|'endall'|'pass',shortest:boolean,repeatlast:boolean)=>dualInputFrameSyncLayout({eofAction,shortest,repeatlast,tsSyncMode:'default'}).inputs.map(input=>`${input.sync}${input.before[0]}${input.after[0]}`).join(' ');
 expect(layout('repeat',false,true)).toBe('2si 1ni');expect(layout('pass',false,true)).toBe('2si 0nn');expect(layout('repeat',false,false)).toBe('2si 0nn');
 expect(layout('endall',false,true)).toBe('2ss 1ns');expect(layout('repeat',true,true)).toBe('2ss 1ns');// repeatlast=0 turns eof_action into pass before endall is considered, so endall is lost without shortest.
 expect(layout('endall',false,false)).toBe('2si 0nn');expect(layout('pass',true,false)).toBe('2ss 0ns');
});
it('runs the framesync state machine like a naive restatement for equal-rate streams',()=>{
 // Naive dual-input rule at one rate: an event per main frame while main runs; after main ends, one per remaining ref frame
 // (main repeated) unless shortest/endall; repeatlast=0 or pass gives a null reference once the reference has ended.
 const naive=(main:number,ref:number,mode:'repeat'|'endall'|'pass')=>{const events:string[]=[];const length=mode==='endall'?Math.min(main,ref):mode==='pass'?main:Math.max(main,ref);for(let n=0;n<length;n++)events.push(`${Math.min(n,main-1)}:${n<ref?n:mode==='repeat'?ref-1:'-'}`);return events;};
 for(const mode of ['repeat','endall','pass'] as const)for(const main of [1,2,5])for(const ref of [1,3,5]){
  const core=createFrameSyncCore<number>([{num:1n,den:25n},{num:1n,den:25n}],dualInputFrameSyncLayout({eofAction:mode,shortest:false,repeatlast:true,tsSyncMode:'default'}),{maxResidentBytes:1<<10,maxSteps:1<<10,timestamp:value=>({value:BigInt(value%100),timeBase:{num:1n,den:25n}}),retain:value=>({value,bytes:1,release(){}})});
  const queues=[Array.from({length:main},(_,n)=>n),Array.from({length:ref},(_,n)=>100+n)],events:string[]=[];
  for(let step=0;step<64;step++){const result=core.poll(input=>{const value=queues[input]!.shift();return value===undefined?{kind:'end',status:'eof',pts:null}:{kind:'frame',value};});if(result.kind==='end')break;if(result.kind==='frame')events.push(`${result.values[0]}:${result.values[1]===null?'-':result.values[1]!-100}`);}
  core.dispose();expect(events,`${mode}/${main}/${ref}`).toEqual(naive(main,ref,mode));
 }
});
it('computes psnr like an independent restatement of the mean squared errors, weights and stats lines',()=>{
 const next=lcg(3);
 for(const [format,width,height,components,rgb]of [['yuv420p',7,5,3,false],['gray',6,3,1,false],['gbrp',5,4,3,true],['yuva420p',6,6,4,false],['yuv444p',3,3,3,false]] as const){
  const a=frame(format,width,height,()=>next()>>>24),b=frame(format,width,height,()=>next()>>>24),{stats,logs,report}=sink(),instance=createPsnrInstance(parsePsnrOptions('stats_file=/s'),{instance:'Parsed_psnr_0',inputs:[{format,width,height},{format,width,height}],filterThreads:4,report});
  const out=instance.combine([a,b],{maxFrameBytes:1<<16});expect(out.planes).toBe(a.planes);
  const layout=pixelLayout(format,width,height),planes=layout.planes.slice(0,components),total=planes.reduce((sum,plane)=>sum+plane.width*plane.height,0);
  const mse=planes.map((plane,index)=>{let sum=0n;for(let i=0;i<plane.bytes;i++){const d=BigInt(a.planes[index]![i]!-b.planes[index]![i]!);sum+=d*d;}return Number(sum)/(plane.width*plane.height);});
  const average=mse.reduce((sum,value,index)=>sum+value*planes[index]!.width*planes[index]!.height/total,0),order=rgb?[2,0,1]:[0,1,2,3],names=rgb?'rgb':'yuva';
  for(let j=0;j<components;j++){const c=order[j]!;expect(Number(out.metadata[`lavfi.psnr.mse.${names[j]}`])).toBeCloseTo(Math.fround(mse[c]!),1);expect(Number(out.metadata[`lavfi.psnr.psnr.${names[j]}`])).toBeCloseTo(10*Math.log10(65025/mse[c]!),4);}
  expect(Number(out.metadata['lavfi.psnr.mse_avg'])).toBeCloseTo(average,1);expect(stats[0]).toMatch(new RegExp(`^n:1 mse_avg:${average.toFixed(2).slice(0,-1)}\\d `));
  instance.combine([a,a],{maxFrameBytes:1<<16});expect(stats[1]).toContain('psnr_avg:inf');instance.finish();instance.finish();
  expect(logs).toHaveLength(1);expect(logs[0]).toMatch(/^PSNR .* average:[\d.]+ min:[\d.]+ max:inf\n$/);
  // A frame without a reference (EXT_NULL) passes unchanged and does not count.
  expect(createPsnrInstance(parsePsnrOptions(null),{instance:'x',inputs:[{format,width,height},{format,width,height}],filterThreads:1}).combine([a,null],{maxFrameBytes:1<<16})).toBe(a);
 }
});
it('computes ssim like a naive window-by-window restatement and keeps the slice partition sum order',()=>{
 // ssim_end1 over every 8x8 window at a 4-pixel step, from direct sums; float32 products and quotient.
 const naive=(a:Uint8Array,b:Uint8Array,width:number,height:number)=>{const f=Math.fround,c1=416,c2=235963;let total=0;
  for(let y=1;y<height>>2;y++){let row=0;for(let x=0;x<(width>>2)-1;x++){let s1=0,s2=0,ss=0,s12=0;for(let dy=0;dy<8;dy++)for(let dx=0;dx<8;dx++){const p=a[(4*(y-1)+dy)*width+4*x+dx]!,q=b[(4*(y-1)+dy)*width+4*x+dx]!;s1+=p;s2+=q;ss+=p*p+q*q;s12+=p*q;}
   const vars=ss*64-s1*s1-s2*s2,covar=s12*64-s1*s2;row+=f(f(f(2*s1*s2+c1)*f(2*covar+c2))/f(f(s1*s1+s2*s2+c1)*f(vars+c2)));}total+=row;}
  return total/(((width>>2)-1)*((height>>2)-1));};
 const next=lcg(5);
 for(const [width,height]of [[16,16],[23,19],[8,12]] as const){
  const base=frame('gray',width,height,()=>next()>>>24),near=frame('gray',width,height,index=>Math.min(255,base.planes[0]![index]!+(next()>>>29)));
  const value=(threads:number)=>{const {stats,report}=sink(),instance=createSsimInstance(parseSsimOptions('f=-'),{instance:'Parsed_ssim_0',inputs:[{format:'gray',width,height},{format:'gray',width,height}],filterThreads:threads,report});return {metadata:instance.combine([base,near],{maxFrameBytes:1<<16}).metadata,stats:stats[0]!};};
  const single=value(1),expected=naive(base.planes[0]!,near.planes[0]!,width,height);
  expect(Number(single.metadata['lavfi.ssim.Y'])).toBe(Number(metadataValue(expected)));expect(single.stats).toBe(`n:1 Y:${formatFixed(expected,6)} All:${formatFixed(expected,6)} (${formatFixed(10*log10(1/(1-expected)),6)})\n`);
  for(const threads of [2,3,16])expect(Math.abs(Number(value(threads).metadata['lavfi.ssim.All'])-expected)).toBeLessThan(1e-6);
 }
 // Identical inputs: ssim 1 and inf dB; planes of fewer than eight pixels give NaN (0/0), printed as nan.
 const flat=frame('yuv420p',8,8,index=>index&255),instance=createSsimInstance(parseSsimOptions(null),{instance:'s',inputs:[{format:'yuv420p',width:8,height:8},{format:'yuv420p',width:8,height:8}],filterThreads:1});
 expect(instance.combine([flat,flat],{maxFrameBytes:1<<16}).metadata).toMatchObject({'lavfi.ssim.Y':'1.000000','lavfi.ssim.U':'nan','lavfi.ssim.All':'nan','lavfi.ssim.dB':'inf'});
});
it('declares the join contract: frameSyncLayout and syncInstance together on role join, examples and path flags',()=>{
 for(const name of ['psnr','ssim']){const op=videoOperator(name)!;expect(op.role).toBe('join');expect(op.paths).toEqual(['graph','stream','actor','timed']);expect(op.refusesCommands).toBe(true);expect(op.outputFiles!(op.parse!({name,options:'stats_file=/a'}).configuration)).toEqual(['/a']);}
 // pix_fmts transcriptions: psnr gray x6, PF(P/P9/P10/P16) x6, PF_NOALPHA(P12/P14) x3, 440/411/410, five yuvj, gbrp x6, gbrap x4; ssim 38.
 expect([psnrPixelFormats.length,new Set(psnrPixelFormats).size,ssimPixelFormats.length,new Set(ssimPixelFormats).size]).toEqual([54,54,38,38]);
 expect(videoOperator('psnr')!.formats!(parsePsnrOptions(null) as never)).toBe(psnrPixelFormats);expect(ssimPixelFormats.slice(0,18).join(' ')).toBe('gray gray9le gray10le gray12le gray14le gray16le yuv420p yuv422p yuv444p yuv440p yuv411p yuv410p yuvj411p yuvj420p yuvj422p yuvj440p yuvj444p gbrp');
 const psnr=videoOperator('psnr')! as VideoOperatorDescriptor;
 const without=(key:'syncInstance'|'frameSyncLayout')=>{const copy:Record<string,unknown>={...psnr};delete copy[key];return copy as unknown as VideoOperatorDescriptor;};
 expect(()=>validateVideoOperator(without('syncInstance'))).toThrow(/join functions|need each other/);expect(()=>validateVideoOperator(without('frameSyncLayout'))).toThrow(/join functions|need each other/);
 expect(()=>validateVideoOperator({...psnr,combine:()=>{throw new Error('x');}})).toThrow(/need each other/);expect(()=>validateVideoOperator({...psnr,role:'frame',frame:(input:VideoFrameData)=>input})).toThrow();
 expect(()=>createPsnrInstance(parsePsnrOptions('stats_file=/a'),{instance:'x',inputs:[{format:'gray',width:4,height:4},{format:'gray',width:4,height:4}],filterThreads:1})).toThrow(/statistics sink/);
 expect(()=>createSsimInstance(parseSsimOptions(null),{instance:'x',inputs:[{format:'gray',width:4,height:4},{format:'gray',width:4,height:5}],filterThreads:1})).toThrow('Width and height of input videos must be same.');
 expect(()=>createSsimInstance(parseSsimOptions(null),{instance:'x',inputs:[{format:'rgba',width:4,height:4},{format:'rgba',width:4,height:4}],filterThreads:1})).toThrow(/not implemented/);
 const warned=sink();createPsnrInstance(parsePsnrOptions(null),{instance:'x',inputs:[{format:'gray',width:4,height:4},{format:'gray',width:4,height:4}],filterThreads:1,timeBases:[{num:1n,den:25n},{num:1n,den:50n}],report:warned.report});
 expect(warned.logs).toEqual(['not matching timebases found between first input: 1/25 and second input 1/50, results may be incorrect!\n']);
});
