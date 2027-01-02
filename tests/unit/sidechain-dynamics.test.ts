import {expect,it} from 'vitest';
import {AudioFilterError,AudioGraphError,AudioGraphOptionError,compileAudioFilterChain,compileAudioFilterComplex,parseAudioGraphFilter} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame,AudioGraphLayout,AudioGraphSampleFormat} from '@edge-ffmpeg/avfilter';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {darwinExp,darwinLog} from '../../packages/avfilter/src/audio/darwin-libm.js';
import {parseSendCommands} from '../../packages/avfilter/src/audio-graph/asendcmd.js';
import {ENOSYS,ERANGE,SidechainFilter} from '../../packages/avfilter/src/audio-graph/sidechain.js';
// sidechaincompress/sidechaingate (packages/avfilter/src/audio-graph/sidechain.ts) and asendcmd (asendcmd.ts) against an independent
// restatement of af_sidechaincompress.c and af_agate.c: the detector reads the sidechain (level_sc, its own channel count), the gain
// applies to the main input, the output is min(main, sidechain) samples, and the reference's fmadd sites are exact single roundings.
const mono:AudioGraphLayout={channels:1,mask:4n},stereo:AudioGraphLayout={channels:2,mask:3n},surround:AudioGraphLayout={channels:3,mask:7n};
const limits={maxFrameBytes:1<<22,maxResidentBytes:1<<26,maxSteps:1<<22};
const F=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
function random(seed:number){let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};}
/** hermite_interpolation with the object code's fmadd sites. */
function hermite(x:number,x0:number,x1:number,p0:number,p1:number,m0:number,m1:number):number{
  const width=x1-x0,t=(x-x0)/width;m0*=width;m1*=width;
  const t2=t*t,t3=t2*t,ct2=F(3,p1,F(-3,p0,-2*m0))-m1,ct3=F(-2,p1,F(2,p0,m0))+m1;
  return F(m0,t,F(ct3,t3,ct2*t2))+p0;
}
type Options=Record<string,number>;
const compressDefaults:Options={levelIn:1,mode:0,threshold:0.125,ratio:2,attack:20,release:250,makeup:1,knee:2.82843,link:0,detection:1,levelSc:1,mix:1};
const gateDefaults:Options={levelIn:1,mode:0,range:0.06125,threshold:0.125,ratio:2,attack:20,release:250,makeup:1,knee:2.828427125,detection:1,link:0,levelSc:1};
/** Detector value of one sidechain sample vector. */
function detector(o:Options,sc:readonly number[]):number{
  let abs=Math.abs(sc[0]!*o.levelSc!);
  if(o.link===1)for(let c=1;c<sc.length;c++)abs=Math.max(Math.abs(sc[c]!*o.levelSc!),abs);
  else{for(let c=1;c<sc.length;c++)abs+=Math.abs(sc[c]!*o.levelSc!);abs/=sc.length;}
  return o.detection?abs*abs:abs;
}
/** sidechaincompress over per-sample vectors: main[n][c], sidechain[n][c]. */
function naiveCompress(o:Options,rate:number,main:readonly number[][],sc:readonly number[][]):number[][]{
  const thres=darwinLog(o.threshold!),root=Math.sqrt(o.knee!),lks=o.threshold!/root,lkp=o.threshold!*root,ks=darwinLog(lks),kp=darwinLog(lkp);
  const cks=(ks-thres)/o.ratio!+thres,ckp=(kp-thres)/o.ratio!+thres,att=Math.min(1,1/(o.attack!*rate/4000)),rel=Math.min(1,1/(o.release!*rate/4000));
  let slope=0;const out:number[][]=[];
  for(let n=0;n<Math.min(main.length,sc.length);n++){
    const abs=detector(o,sc[n]!);slope=F(abs-slope,abs>slope?att:rel,slope);
    const det=o.mode?slope<(o.detection?lkp*lkp:lkp):slope>(o.detection?lks*lks:lks);let gain=1;
    if(slope>0&&det){
      let s=darwinLog(slope);if(o.detection)s*=0.5;
      let g=(s-thres)/o.ratio!+thres;const delta=1/o.ratio!;
      if(o.mode){if(o.knee!>1&&s>ks)g=hermite(s,kp,ks,kp,cks,1,delta);}else if(o.knee!>1&&s<kp)g=hermite(s,ks,kp,ks,ckp,1,delta);
      gain=darwinExp(g-s);
    }
    out.push(main[n]!.map(x=>F(gain*o.makeup!,o.mix!,1-o.mix!)*(x*o.levelIn!)));
  }
  return out;
}
/** sidechaingate over per-sample vectors. */
function naiveGate(o:Options,rate:number,main:readonly number[][],sc:readonly number[][]):number[][]{
  const lt=o.detection?o.threshold!*o.threshold!:o.threshold!,root=Math.sqrt(o.knee!),lkp=lt*root,lks=lt/root,thres=darwinLog(lt),ks=darwinLog(lks),kp=darwinLog(lkp);
  const att=Math.min(1,1/(o.attack!*rate/4000)),rel=Math.min(1,1/(o.release!*rate/4000));
  let slope=0;const out:number[][]=[];
  for(let n=0;n<Math.min(main.length,sc.length);n++){
    const abs=detector(o,sc[n]!);slope=F(abs-slope,abs>slope?att:rel,slope);
    let gain=1;
    if(slope>0&&(o.mode?slope>lks:slope<lkp)){
      const s=darwinLog(slope);let g=F(s-thres,o.ratio!,thres);
      if(o.mode){if(o.knee!>1&&s<kp)g=hermite(s,kp,ks,F(kp-thres,o.ratio!,thres),ks,o.ratio!,1);}else if(o.knee!>1&&s>ks)g=hermite(s,ks,kp,F(ks-thres,o.ratio!,thres),kp,o.ratio!,1);
      gain=Math.max(o.range!,darwinExp(g-s));
    }
    const factor=o.levelIn!*gain*o.makeup!;
    out.push(main[n]!.map(x=>x*factor));
  }
  return out;
}
/** Bursty signal: loud, quiet and silent sections with a per-seed phase. */
function signal(samples:number,channels:number,seed:number):number[][]{
  const next=random(seed);const phase=next()*6;
  return Array.from({length:samples},(_,n)=>Array.from({length:channels},(_,c)=>{const section=Math.floor((n+seed*37)/120)%5;return [0.95,0.3,0.02,0,0.6][section]!*Math.sin(n*0.07+phase+c)+(next()-0.5)*0.01;}));
}
/** Packed dbl frames of the given sizes. */
function frames(values:readonly number[][],sizes:readonly number[],rate:number):AudioGraphFrame[]{
  const channels=values[0]!.length,out:AudioGraphFrame[]=[];let at=0,index=0;
  while(at<values.length){
    const samples=Math.min(sizes[index++%sizes.length]!,values.length-at),plane=new Uint8Array(samples*channels*8),view=new DataView(plane.buffer);
    for(let n=0;n<samples;n++)for(let c=0;c<channels;c++)view.setFloat64((n*channels+c)*8,values[at+n]![c]!,true);
    out.push({format:'dbl',channels,sampleRate:rate,samples,planes:[plane],pts:BigInt(at)});at+=samples;
  }
  return out;
}
const source=(list:readonly AudioGraphFrame[])=>{let i=0;return {async next(){return list[i++]??null;}};};
async function run(description:string,inputs:readonly {frames:readonly AudioGraphFrame[];layout:AudioGraphLayout;format?:AudioGraphSampleFormat}[],rate:number,output:AudioGraphSampleFormat='dbl',runLimits:typeof limits&{signal?:AbortSignal}=limits){
  const plan=compileAudioFilterComplex(description).plan(inputs.map(input=>({format:input.format??'dbl',sampleRate:rate,layout:input.layout})),[{format:output}]);
  const out:AudioGraphFrame[]=[];
  await plan.run(inputs.map(input=>source(input.frames)),(_pad,frame)=>{if(frame)out.push(frame);},runLimits);
  return {plan,out};
}
const read=(list:readonly AudioGraphFrame[],channels:number)=>list.flatMap(frame=>{const view=new DataView(frame.planes[0]!.buffer,frame.planes[0]!.byteOffset,frame.planes[0]!.byteLength);return Array.from({length:frame.samples},(_,n)=>Array.from({length:channels},(_,c)=>view.getFloat64((n*channels+c)*8,true)));});
const bits=(values:readonly number[][])=>values.map(vector=>vector.map(value=>Object.is(value,-0)?'-0':value.toString(16)).join(' '));
it('parses every option of both filters like ff_filter_opt_parse: defaults, positionals in AVOption order, constants, bounds and refusals',()=>{
  expect(parseAudioGraphFilter('sidechaincompress',null)).toEqual({filter:'sidechaincompress',settings:compressDefaults});
  expect(parseAudioGraphFilter('sidechaingate',null)).toEqual({filter:'sidechaingate',settings:gateDefaults});
  expect(parseAudioGraphFilter('sidechaincompress','2:upward:0.5:4:1:50:3:1:maximum:peak:0.25:0.5')).toEqual({filter:'sidechaincompress',settings:{levelIn:2,mode:1,threshold:0.5,ratio:4,attack:1,release:50,makeup:3,knee:1,link:1,detection:0,levelSc:0.25,mix:0.5}});
  // agate_sidechaingate declares detection before link.
  expect(parseAudioGraphFilter('sidechaingate','2:1:0.2:0.3:3:1:50:1:1:peak:maximum:0.5')).toEqual({filter:'sidechaingate',settings:{levelIn:2,mode:1,range:0.2,threshold:0.3,ratio:3,attack:1,release:50,makeup:1,knee:1,detection:0,link:1,levelSc:0.5}});
  expect(parseAudioGraphFilter('sidechaincompress','0.5:threshold=0.001:mix=0')).toMatchObject({settings:{levelIn:0.5,threshold:0.001,mix:0}});
  for(const [filter,text] of [['sidechaincompress','threshold=0.0009'],['sidechaincompress','ratio=20.5'],['sidechaincompress','attack=2001'],['sidechaincompress','level_sc=65'],['sidechaincompress','mix=-0.1'],
    ['sidechaingate','ratio=9001'],['sidechaingate','range=1.5'],['sidechaingate','mode=2'],['sidechaingate','link=-1'],['sidechaincompress','knee=0.5']] as const)
    expect(()=>parseAudioGraphFilter(filter,text),text).toThrow(AudioGraphOptionError);
  expect(()=>parseAudioGraphFilter('sidechaincompress','range=0.5')).toThrow(AudioGraphOptionError);
  expect(()=>parseAudioGraphFilter('sidechaingate','1:0:0.1:0.1:2:20:250:1:2:1:0:1:9')).toThrow(AudioGraphOptionError);
  for(const [filter,text,message] of [['sidechaincompress','threshold=0.1+0.1',/Only plain decimal/],['sidechaingate','threshold=-20dB',/Only plain decimal/],['sidechaincompress','mode=fast',/Only downward, upward or an integer/],
    ['sidechaincompress','enable=1',/timeline enable/],['sidechaingate','enable=t',/timeline enable/],['sidechaingate','mode=upward:threshold=0',/NaN gain/],['sidechaingate','mode=1:threshold=1e-170',/squares to 0/]] as const){
    expect(()=>parseAudioGraphFilter(filter,text),text).toThrow(message);
    expect(()=>parseAudioGraphFilter(filter,text),text).not.toThrow(AudioGraphOptionError);
  }
  // A simple filtergraph cannot host either filter.
  for(const name of ['sidechaincompress','sidechaingate'])expect(()=>compileAudioFilterChain(name)).toThrow(AudioFilterError);
  expect(()=>compileAudioFilterChain('volume=2,sidechaingate=threshold=0.1')).toThrow(/main and a sidechain input.*-filter_complex/);
});
it('matches the restatement over 192 runs: channel counts, pad frame sizes, either pad ending first and every option class',async()=>{
  const compress:readonly Options[]=[{},{threshold:0.02,ratio:6},{mode:1,threshold:0.3},{detection:0,link:1,threshold:0.05},{knee:1,threshold:0.1,makeup:3},{levelIn:2,levelSc:8,mix:0.4},{attack:0.01,release:9000,ratio:20},{threshold:0.000976563,ratio:20,makeup:64}];
  const gate:readonly Options[]=[{},{threshold:0.2,range:0.01},{mode:1,threshold:0.2,ratio:3},{detection:0,link:1,threshold:0.15},{knee:1,threshold:0.1,makeup:4},{levelIn:2,levelSc:8,range:0},{attack:0.01,release:0.01,ratio:9000},{threshold:0,range:0.5}];
  const shapes:readonly (readonly [AudioGraphLayout,AudioGraphLayout,number,number,readonly number[],readonly number[]])[]=[
    [mono,mono,1500,1500,[1024],[1024]],[mono,stereo,1700,1200,[300,77],[1024]],[stereo,mono,1100,1900,[512],[333,1]],[stereo,surround,2048,2048,[2048],[7,500]],
    [surround,stereo,900,1000,[128],[129]],[mono,surround,1300,640,[640],[100,200,300]]];
  let runs=0;const rate=44100;
  for(const [filter,sets,naive,defaults]of [['sidechaincompress',compress,naiveCompress,compressDefaults],['sidechaingate',gate,naiveGate,gateDefaults]] as const){
    for(const [index,set]of sets.entries())for(const [shape,[main,sc,mainLength,scLength,mainSizes,scSizes]]of shapes.entries()){
      // Both length orders, so either pad reaches EOF first.
      for(const swapped of [false,true]){
        const a=signal(swapped?scLength:mainLength,main.channels,index*7+shape),b=signal(swapped?mainLength:scLength,sc.channels,index*11+shape+100);
        const options={...defaults,...set},text=Object.entries(set).map(([key,value])=>`${key.replace(/[A-Z]/g,letter=>'_'+letter.toLowerCase())}=${value}`).join(':');
        const description=`${filter}${text?'='+text:''}`;
        const {plan,out}=await run(description,[{frames:frames(a,mainSizes,rate),layout:main},{frames:frames(b,scSizes,rate),layout:sc}],rate);
        expect(plan.outputs[0]!.layout).toEqual(main);
        expect(bits(read(out,main.channels)),`${filter} ${text} shape ${shape}`).toEqual(bits(naive(options,rate,a,b)));
        // pts count output samples from zero.
        let pts=0n;for(const frame of out){expect(frame.pts).toBe(pts);pts+=BigInt(frame.samples);}
        runs++;
      }
    }
  }
  expect(runs).toBe(192);
});
it('negotiates dbl for both pads with conversions, keeps the sidechain layout independent, and refuses rate mismatches',()=>{
  const graph=compileAudioFilterComplex('sidechaincompress');
  const plan=graph.plan([{format:'s16',sampleRate:16000,layout:stereo},{format:'flt',sampleRate:16000,layout:surround}],[{format:'s16'}]);
  expect(plan.outputs[0]).toMatchObject({format:'s16',sampleRate:16000,layout:stereo,layoutName:'stereo'});
  expect(plan.conversions).toEqual([{from:'s16',to:'dbl'},{from:'flt',to:'dbl'},{from:'dbl',to:'s16'}]);
  expect(plan.floatToInteger).toBe(true);
  expect(compileAudioFilterComplex('sidechaingate').plan([{format:'dbl',sampleRate:8000,layout:mono},{format:'dbl',sampleRate:8000,layout:mono}],[{format:'dbl'}]).conversions).toEqual([]);
  expect(()=>graph.plan([{format:'dbl',sampleRate:16000,layout:mono},{format:'dbl',sampleRate:44100,layout:mono}],[{format:'dbl'}])).toThrow(/different sample rates/);
  expect(compileAudioFilterComplex('[0]asplit[a][b];[a][b]sidechaincompress').inputs).toHaveLength(1);
  expect(compileAudioFilterComplex('sidechaingate').inputs).toHaveLength(2);
});
it('parses asendcmd intervals like f_sendcmd.c: flags, separators, comments, quoting, sorting and errors',()=>{
  expect(()=>parseSendCommands('1 [enterzz|expr] t c a')).toThrow(/\[expr\] commands are not implemented/);
  expect(parseSendCommands('1 [enterzz|leave] t c a')[0]!.commands[0]!.flags).toBe(3);
  const parsed=parseSendCommands("# comment\n2.5-3 [enter+leave] a b c, [leave] x y;0.5 'side chain' threshold '0.1 0.2';0.5 z w");
  expect(parsed.map(interval=>interval.index)).toEqual([1,2,0]);
  expect(parsed[2]).toEqual({startTs:2500000n,endTs:3000000n,index:0,commands:[{flags:3,target:'a',command:'b',arg:'c',index:0},{flags:2,target:'x',command:'y',arg:'',index:1}]});
  expect(parsed[0]).toEqual({startTs:500000n,endTs:(1n<<63n)-1n,index:1,commands:[{flags:1,target:'side chain',command:'threshold',arg:'0.1 0.2',index:0}]});
  expect(parseSendCommands('--1-2 t c')[0]).toMatchObject({startTs:1000000n,endTs:2000000n});
  expect(parseSendCommands('1ms t c a')[0]!.startTs).toBe(1000n);
  for(const [text,message] of [['',/No commands were specified/],['  # only a comment',/No commands were specified/],['1 [enter]',/No target specified/],['1 t',/No command specified/],['1 [bad] t c',/Unknown flag/],['1 [enter t c',/Invalid flags char|Missing flag terminator/],
    ['2-1 t c',/cannot be lesser than start time/],['x t c',/Invalid start time/],['1-y t c',/Invalid end time/],['1 t c a b',/Missing separator/],['1 t c;2 t c x y',/Missing separator/],['-- t c',/Invalid interval specification/]] as const)
    expect(()=>parseSendCommands(text),text).toThrow(message);
});
it('runs process_command like Native: ENOSYS, ERANGE and EINVAL leave state alone, compressor options re-run config_output, gate options do not',()=>{
  const compress=parseAudioGraphFilter('sidechaincompress','threshold=0.05');
  const filter=new SidechainFilter('x',compress as never,{channels:1,sampleRate:16000},1);
  expect(filter.command('nosuch','1')).toBe(ENOSYS);
  expect(filter.command('upward','1')).toBe(ENOSYS);
  expect(filter.command('threshold','2')).toBe(ERANGE);
  expect(filter.command('threshold','')).toBe(-22);
  expect(()=>filter.command('threshold','0.1*2')).toThrow(AudioGraphError);
  expect(filter.command('threshold','0.5')).toBe(0);
  expect(filter.command('mode','upward')).toBe(0);
  expect(filter.command('link','1')).toBe(0);
  expect(filter.command('link','2')).toBe(ERANGE);
});
it('applies asendcmd commands at the frame whose timestamp enters the interval, matching the restatement',async()=>{
  const rate=8000,a=signal(4000,1,3),b=signal(4000,1,4),sizes=[500];
  const inputs=[{frames:frames(a,sizes,rate),layout:mono},{frames:frames(b,sizes,rate),layout:mono}];
  // The command reaches the filter when the frame at pts 2000 (0.25 s) passes asendcmd, before the filter has consumed that frame.
  const {out}=await run("[0]asendcmd=c='0.25 sidechaincompress threshold 0.01'[m];[m][1]sidechaincompress=threshold=0.2",inputs,rate);
  const values=read(out,1),before=naiveCompress({...compressDefaults,threshold:0.2},rate,a,b),after=naiveCompress({...compressDefaults,threshold:0.2},rate,a.slice(0,2000),b.slice(0,2000));
  expect(bits(values.slice(0,2000))).toEqual(bits(after));
  expect(bits(values.slice(0,2000))).toEqual(bits(before.slice(0,2000)));
  expect(bits(values.slice(2000))).not.toEqual(bits(before.slice(2000)));
  // The gate keeps agate_config_input's threshold: a threshold command does not change the output, a makeup command does.
  const gate=async(commands:string)=>read((await run(`[0]asendcmd=c='${commands}'[m];[m][1]sidechaingate=threshold=0.2`,inputs,rate)).out,1);
  const plain=naiveGate({...gateDefaults,threshold:0.2},rate,a,b);
  expect(bits(await gate('0.25 sidechaingate threshold 0.9'))).toEqual(bits(plain));
  expect(bits(await gate('0.25 sidechaingate makeup 3'))).not.toEqual(bits(plain));
  expect(bits(await gate('0.25 sidechaingate ping'))).toEqual(bits(plain));
  await expect(run("[0]asendcmd=c='0.25 sidechaingate enable 0'[m];[m][1]sidechaingate",inputs,rate)).rejects.toThrow(/timeline enable commands/);
  await expect(run("[0]asplit[x][y];[y][1]amix[s];[x]asendcmd=c='0.1 all normalize 0'[m];[m][s]sidechaingate",[inputs[0]!,inputs[1]!],rate)).rejects.toThrow(/amix runtime commands/);
});
it('refuses non-finite samples and gains, enforces budgets and cancellation',async()=>{
  const rate=8000,a=signal(3000,1,1),b=signal(3000,1,2);
  const bad=a.map((vector,n)=>n===1500?[Number.NaN]:vector);
  await expect(run('sidechaincompress',[{frames:frames(bad,[500],rate),layout:mono},{frames:frames(b,[500],rate),layout:mono}],rate)).rejects.toThrow(/Non-finite sidechaincompress input/);
  await expect(run('sidechaingate',[{frames:frames(a,[500],rate),layout:mono},{frames:frames(bad,[500],rate),layout:mono}],rate)).rejects.toThrow(/Non-finite sidechaingate input/);
  // A long main input against a sidechain that has not delivered keeps main samples in the FIFO and links.
  await expect(run('sidechaincompress',[{frames:frames(signal(20000,2,3),[20000],rate),layout:stereo},{frames:frames(b,[3000],rate),layout:mono}],rate,'dbl',{...limits,maxResidentBytes:100000})).rejects.toThrow(/maxResidentBytes/);
  await expect(run('sidechaincompress',[{frames:frames(a,[500],rate),layout:mono},{frames:frames(b,[500],rate),layout:mono}],rate,'dbl',{...limits,maxSteps:5})).rejects.toThrow(/activation budget/);
  const controller=new AbortController();controller.abort();
  await expect(run('sidechaingate',[{frames:frames(a,[500],rate),layout:mono},{frames:frames(b,[500],rate),layout:mono}],rate,'dbl',{...limits,signal:controller.signal})).rejects.toThrow();
  // A gain that is not finite (upward gate reaching an -inf threshold through a runtime mode change) is refused.
  await expect(run("[0]asendcmd=c='0.1 sidechaingate mode upward'[m];[m][1]sidechaingate=threshold=0",[{frames:frames(a,[500],rate),layout:mono},{frames:frames(b,[500],rate),layout:mono}],rate)).rejects.toThrow(/gain is not finite/);
});
