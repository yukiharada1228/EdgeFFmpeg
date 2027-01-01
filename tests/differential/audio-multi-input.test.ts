import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterComplex} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame,AudioGraphSampleFormat} from '@edge-ffmpeg/avfilter';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
/** Sources rendered by the reference from lavfi sine/anoisesrc at 44100 Hz (48000 Hz only for the rate refusal). */
const fixtures:readonly (readonly [string,readonly string[]])[]=[
  ['m1.wav',['-f','lavfi','-i','sine=f=440:d=1.0']],['m2.wav',['-f','lavfi','-i','sine=f=660:d=0.5']],['m3.wav',['-f','lavfi','-i','sine=f=1000:d=0.8']],
  ['m4.wav',['-f','lavfi','-i','sine=f=220:d=0.3:samples_per_frame=777']],
  ['f1.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=1.1:seed=7','-c:a','pcm_f32le']],['f2.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.7:c=pink:seed=3:a=0.9','-c:a','pcm_f32le']],
  ['d1.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.9:seed=11','-c:a','pcm_f64le']],['d2.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.6:seed=12:a=0.7','-c:a','pcm_f64le']],
  ['i32.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=1.2:seed=9','-c:a','pcm_s32le']],['i24.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=1.3:seed=29','-c:a','pcm_s24le']],
  ['u8.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=1.2:seed=19','-c:a','pcm_u8']],
  ['s1.wav',['-f','lavfi','-i','sine=f=300:d=0.9','-ac','2']],['s2.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.6:seed=5','-ac','2','-c:a','pcm_s16le']],
  ['c51.wav',['-f','lavfi','-i','sine=f=500:d=0.4','-af','aformat=channel_layouts=5.1']],
  ['r48.wav',['-f','lavfi','-i','sine=f=440:d=0.5:r=48000']],
];
async function harness(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix));
  for(const [name,args]of fixtures)execFileSync(native,['-v','error','-y',...args,join(root,name)]);
  execFileSync(native,['-v','error','-y','-i',join(root,'m1.wav'),join(root,'m1.flac')]);
  execFileSync(native,['-v','error','-y','-i',join(root,'s1.wav'),join(root,'s1.flac')]);
  execFileSync(native,['-v','error','-y','-i',join(root,'i24.wav'),'-c:a','flac','-compression_level','0',join(root,'i24.flac')]);
  execFileSync(native,['-v','error','-y','-i',join(root,'m2.wav'),'-f','s16le',join(root,'m2.raw')]);
  execFileSync(native,['-v','error','-y','-i',join(root,'f1.wav'),'-f','f32le',join(root,'f1.raw')]);
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
  const frontend=new FFmpeg({filesystem,backend:createMediaBackend({flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
  let index=0;
  /** Runs the same command through Native and Edge with every output written to a file, and compares each output byte for byte. */
  const compare=async(inputs:readonly (string|readonly string[])[],graph:string,outputs:readonly (readonly [readonly string[],string])[],globals:readonly string[]=['-cpuflags','0'])=>{
    const id=index++,files=inputs.map(input=>typeof input==='string'?['-i',input]:[...input.slice(0,-1),'-i',input.at(-1)!]);
    const nativeArgs=['-v','error','-y',...globals,...files.flatMap(file=>[...file.slice(0,-1),join(root,file.at(-1)!)]),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,join(root,`native-${id}-${output}.${ext}`)])];
    execFileSync(native,nativeArgs);
    const result=await frontend.exec(['-y',...globals,...files.flatMap(file=>[...file.slice(0,-1),'/'+file.at(-1)!]),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,`/edge-${id}-${output}.${ext}`])]);
    const label=JSON.stringify({inputs,graph,outputs});
    expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
    for(let output=0;output<outputs.length;output++)expect(readFileSync(join(root,`edge-${id}-${output}.${outputs[output]![1]}`)).equals(readFileSync(join(root,`native-${id}-${output}.${outputs[output]![1]}`))),`${label} output ${output}`).toBe(true);
    return outputs.length;
  };
  return {root,frontend,compare};
}
const md5=['-f','framemd5'] as const,crc=['-f','framecrc'] as const,wav=[] as const;
it('matches native amix bytes across durations, weights, normalize, dropout transitions, input formats and output encodings',async()=>{
  const {root,compare}=await harness('edgeffmpeg-amix-');
  let compared=0;
  try{
    // The first input outlives or bounds the others (longest, first and shortest): output frames follow its packets, so Native is deterministic.
    const graphs=['amix','amix=duration=first','amix=duration=shortest','amix=inputs=2:dropout_transition=0.25','amix=2:longest:3.5','amix=weights=0.25 3','amix=weights=-1 0.5','amix=weights=2 1:normalize=0','amix=weights=1 -2:normalize=false','amix=dropout_transition=0','amix=weights=0 1'];
    for(const graph of graphs)for(const [pair,codec]of [[['m1.wav','m2.wav'],'pcm_s16le'],[['m1.wav','m3.wav'],'pcm_f32le'],[['f1.wav','f2.wav'],'pcm_f32le'],[['d1.wav','d2.wav'],'pcm_f64le'],[['i24.wav','d1.wav'],'pcm_s24le'],[['i32.wav','m2.wav'],'pcm_s32le'],[['u8.wav','m3.wav'],'pcm_u8'],[['s1.wav','s2.wav'],'pcm_s16le']] as const)
      compared+=await compare(pair,graph,[[['-c:a',codec,...md5],'md5']]);
    for(const graph of ['amix=inputs=3','amix=inputs=3:weights=1 2 3','amix=3:first:1.5:3 1','amix=inputs=3:duration=shortest:weights=0.3 0.7 1.1','amix=inputs=3:normalize=0:weights=0.5'])
      for(const [trio,codec]of [[['m1.wav','m2.wav','m3.wav'],'pcm_s16le'],[['m1.wav','m2.wav','m3.wav'],'pcm_f32le'],[['f1.wav','m3.wav','f2.wav'],'pcm_f32le'],[['d1.wav','m3.wav','d2.wav'],'pcm_f64le'],[['i24.wav','m1.wav','u8.wav'],'pcm_s24le']] as const)
        compared+=await compare(trio,graph,[[['-c:a',codec,...md5],'md5']]);
    compared+=await compare(['i24.wav','m1.wav','m2.wav','m3.wav'],'amix=inputs=4:dropout_transition=0.1',[[md5,'md5']]);
    compared+=await compare(['m1.wav','m4.wav','m2.wav','m3.wav'],'amix=4:weights=4 3 2 1',[[['-c:a','pcm_f32le',...crc],'crc']]);
    // WAV and raw outputs, and the mixing format chosen by the output codec (dbl for pcm_f64le) or by an earlier float input.
    for(const [pair,graph,args]of [[['m1.wav','m2.wav'],'amix',wav],[['m1.wav','m2.wav'],'amix',['-c:a','pcm_f64le']],[['f2.wav','d2.wav'],'amix',['-c:a','pcm_s16le']],[['d2.wav','f2.wav'],'amix=duration=first',['-c:a','pcm_f32le']],[['m1.wav','d2.wav'],'amix=weights=1 3',['-c:a','pcm_f32le','-f','f32le']],[['s1.wav','s2.wav'],'amix=duration=shortest',['-c:a','pcm_s24le']]] as const)
      compared+=await compare(pair,graph,[[args,(args as readonly string[]).includes('f32le')?'raw':'wav']]);
    // After the first input ends under duration=longest, Native picks chunk sizes by thread arrival order; with an instant transition the samples are still fixed.
    compared+=await compare(['m2.wav','m1.wav'],'amix=dropout_transition=0',[[['-f','s16le'],'raw']]);
    compared+=await compare(['m2.wav','m1.wav','m3.wav'],'amix=3:dropout_transition=0:weights=1 2 3',[[['-c:a','pcm_f32le','-f','f32le'],'raw']]);
    expect(compared).toBe(11*8+5*5+2+6+2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native amerge, join and asplit bytes across layouts, maps, formats, outputs and composed graphs',async()=>{
  const {root,compare}=await harness('edgeffmpeg-amerge-join-');
  let compared=0;
  try{
    // amerge: disjoint layouts concatenate in native order (routes), overlaps fall back to the default layout; every packed format.
    for(const [inputs,graph]of [[['m1.wav','m2.wav'],'amerge'],[['s1.wav','m3.wav'],'amerge'],[['m3.wav','s1.wav'],'amerge'],[['c51.wav','s1.wav'],'amerge'],[['s1.wav','m3.wav','c51.wav'],'amerge=inputs=3'],[['m1.wav','m1.wav','m1.wav'],'amerge=inputs=3'],[['s1.wav','s2.wav'],'amerge'],[['m4.wav','m1.wav'],'amerge=2'],[['m1.wav'],'amerge=inputs=1'],[['u8.wav','m1.wav'],'amerge'],[['i32.wav','i24.wav'],'amerge'],[['f1.wav','f2.wav'],'amerge'],[['d1.wav','d2.wav'],'amerge'],[['f1.wav','i32.wav'],'amerge'],[['d2.wav','m3.wav','f2.wav'],'amerge=3']] as const)
      for(const output of [[md5,'md5'],[wav,'wav']] as const)compared+=await compare(inputs,graph,[output]);
    compared+=await compare(['f1.wav','i32.wav'],'amerge',[[['-c:a','pcm_f32le',...md5],'md5']]);
    compared+=await compare(['m1.wav','f2.wav'],'amerge',[[['-c:a','pcm_f64le',...crc],'crc']]);
    // join: guessed maps (matching names, then any unused channel), explicit index and name maps, planar output converted to the encoder
    // format. Native may end a join early by thread arrival order when a middle input is the shortest, so the shortest input is first or last.
    for(const [inputs,graph]of [[['m1.wav','m2.wav'],'join'],[['m2.wav','m1.wav'],'join=channel_layout=stereo'],[['s1.wav','m3.wav'],'join=channel_layout=3.0'],[['s1.wav','m2.wav'],'join=inputs=2:channel_layout=3.0:map=1.0-FC|0.FL-FL|0.FR-FR'],[['s1.wav','s2.wav'],'join=channel_layout=quad:map=0.0-FL|0.1-FR|1.FL-BL|1.1-BR'],[['c51.wav','s2.wav'],'join=channel_layout=7.1:map=0.0-FL|0.1-FR|0.2-FC|0.3-LFE|0.4-BL|0.5-BR|1.0-SL|1.1-SR'],[['m2.wav','m1.wav','m3.wav'],'join=3:2.1'],[['m1.wav','m3.wav','m2.wav'],'join=3:2.1'],[['s1.wav'],'join=inputs=1:channel_layout=mono:map=0.FR-FC'],[['m1.wav','m3.wav'],'join=channel_layout=FL+FR'],[['f1.wav','f2.wav'],'join'],[['d1.wav','m3.wav'],'join'],[['i24.wav','u8.wav'],'join'],[['m4.wav','m1.wav'],'join'],[['m1.wav','m4.wav'],'join=channel_layout=3:map=0.0-FL|1.0-FR']] as const)
      for(const output of [[md5,'md5'],[wav,'wav']] as const)compared+=await compare(inputs,graph,[output]);
    compared+=await compare(['f1.wav','f2.wav'],'join',[[['-c:a','pcm_f32le',...md5],'md5']]);
    // asplit: every output file receives every frame; composed graphs through labels.
    compared+=await compare(['m1.wav'],'asplit[a][b]',[[['-map','[a]',...md5],'md5'],[['-map','[b]'],'wav']]);
    compared+=await compare(['s1.wav'],'asplit=3[a][b][c]',[[['-map','[c]','-c:a','pcm_f32le',...md5],'md5'],[['-map','[a]',...crc],'crc'],[['-map','[b]','-c:a','pcm_u8'],'wav']]);
    compared+=await compare(['m1.wav'],'asplit=3[a][b][c];[a][b][c]amix=3',[[md5,'md5']]);
    compared+=await compare(['m1.wav','m2.wav'],'[0][1]amix,asplit[x][y];[x][y]amerge',[[md5,'md5']]);
    compared+=await compare(['s1.wav'],'asplit[l][r];[l][r]join=channel_layout=quad',[[md5,'md5']]);
    // amerge emits whatever both inputs have queued; with three inputs Native batches the frames that arrive before the graph is
    // configured, so only the samples (raw and WAV) are compared here.
    compared+=await compare(['m1.wav','m3.wav','s1.wav'],'[0][1]amerge[st];[st][2:a]amix=duration=first[mix];[mix]asplit[o1][o2]',[[['-map','[o1]','-f','s16le'],'raw'],[['-map','[o2]','-c:a','pcm_f32le'],'wav']]);
    compared+=await compare(['m1.wav','m3.wav'],'[1:a:0]asplit[p][q];[0:0][p]amerge[m];[m][q]join=channel_layout=3.0[j]',[[['-map','[j]',...md5],'md5']]);
    // Raw PCM and FLAC inputs.
    compared+=await compare([['-f','s16le','-ar','44100','-ac','1','m2.raw'],'m1.wav'],'amix=duration=shortest',[[md5,'md5']]);
    compared+=await compare([['-f','f32le','-ar','44100','-ac','1','f1.raw'],'f2.wav'],'amerge',[[md5,'md5']]);
    compared+=await compare(['m1.flac','m2.wav'],'amix',[[md5,'md5']]);
    compared+=await compare(['s1.flac','m3.wav'],'join=channel_layout=3.0',[[wav,'wav']]);
    compared+=await compare(['i24.flac','m1.flac'],'amerge',[[['-c:a','pcm_s24le',...md5],'md5']]);
    compared+=await compare(['i24.flac','m1.wav'],'amix=duration=shortest',[[['-c:a','pcm_s24le',...md5],'md5']]);
    // Integer-only graphs need no scalar flag.
    compared+=await compare(['m1.wav','m2.wav'],'amerge',[[md5,'md5']],[]);
    compared+=await compare(['s1.wav','m2.wav'],'join=channel_layout=3.0,asplit[a][b]',[[['-map','[a]'],'wav'],[['-map','[b]',...md5],'md5']],[]);
    expect(compared).toBe(15*2+2+15*2+1+2+3+1+1+1+2+1+6+1+2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native framemd5 rows through the programmatic graph API',async()=>{
  const {root}=await harness('edgeffmpeg-audio-graph-api-');
  try{
    const decode=(name:string)=>{
      const bytes=readFileSync(join(root,name)),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      // Canonical 44-byte s16 mono/stereo headers from the reference (no LIST chunk with -bitexact input rendering is not guaranteed): locate 'data'.
      let offset=12;while(String.fromCharCode(...bytes.subarray(offset,offset+4))!=='data')offset+=8+view.getUint32(offset+4,true);
      const channels=view.getUint16(22,true),size=view.getUint32(offset+4,true);
      return {channels,data:bytes.subarray(offset+8,offset+8+size)};
    };
    const source=(name:string)=>{const {channels,data}=decode(name),block=channels*2,total=data.length/block;let position=0;return {channels,async next():Promise<AudioGraphFrame|null>{if(position>=total)return null;const samples=Math.min(4096,total-position),frame:AudioGraphFrame={format:'s16',channels,sampleRate:44100,samples,planes:[data.slice(position*block,(position+samples)*block)],pts:BigInt(position)};position+=samples;return frame;}};};
    let compared=0;
    for(const [inputs,graph,codec]of [[['m1.wav','m2.wav'],'amix','s16'],[['m1.wav','m2.wav','m3.wav'],'amix=3:weights=1 2 3','flt'],[['s1.wav','m3.wav'],'amerge','s16'],[['s1.wav','m2.wav'],'join=channel_layout=3.0','s16'],[['m1.wav'],'asplit=2,amix','s16']] as const){
      const plan=compileAudioFilterComplex(graph).plan(inputs.map(name=>({format:'s16',sampleRate:44100,layout:{channels:decode(name).channels,mask:decode(name).channels===1?4n:3n}})),[{format:codec as AudioGraphSampleFormat}]);
      const rows:string[]=[];
      await plan.run(inputs.map(source),(_output,frame)=>{if(frame)rows.push(`0, ${String(frame.pts).padStart(10)}, ${String(frame.pts).padStart(10)}, ${String(frame.samples).padStart(8)}, ${String(frame.planes[0]!.length).padStart(8)}, ${createHash('md5').update(frame.planes[0]!).digest('hex')}`);},{maxFrameBytes:1<<20,maxResidentBytes:1<<24,maxSteps:1<<20});
      const expected=execFileSync(native,['-v','error','-cpuflags','0',...inputs.flatMap(name=>['-i',join(root,name)]),'-filter_complex',graph,'-c:a',codec==='flt'?'pcm_f32le':'pcm_s16le','-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line));
      expect(rows,graph).toEqual(expected);compared++;
    }
    expect(compared).toBe(5);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses unsupported forms before creating any output',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-audio-graph-errors-');
  try{
    let index=0;
    const refuse=async(label:string,inputs:readonly string[],graph:string,args:readonly string[],message:RegExp,nativeStatus:number|null,globals:readonly string[]=['-cpuflags','0'])=>{
      const out=`/refused-${index++}.wav`,result=await frontend.exec(['-y',...globals,...inputs.flatMap(name=>['-i','/'+name]),'-filter_complex',graph,...args,out]);
      expect(result.exitCode,label).not.toBe(0);expect(result.diagnostics.at(-1)?.message,label).toMatch(message);expect(existsSync(join(root,out.slice(1))),label).toBe(false);
      if(nativeStatus!==null)expect(spawnSync(native,['-v','error','-y',...globals,...inputs.flatMap(name=>['-i',join(root,name)]),'-filter_complex',graph,...args,join(root,`native-refused-${index}.wav`)]).status,label).toBe(nativeStatus);
    };
    // Native converts implicitly (auto-inserted aresample); those conversions are not implemented.
    await refuse('rate mismatch',['m1.wav','r48.wav'],'amix',[],/different sample rates.*aresample/,0);
    await refuse('amerge rate mismatch',['m1.wav','r48.wav'],'amerge',[],/different sample rates/,0);
    await refuse('join rate mismatch',['r48.wav','m1.wav'],'join',[],/different sample rates/,0);
    await refuse('amix layout mismatch',['m1.wav','s1.wav'],'amix',[],/different channel layouts.*remix/,0);
    await refuse('amix float to integer without scalar flags',['m1.wav','m2.wav'],'amix',[],/-cpuflags 0/,0,[]);
    // Native rejects these options too.
    await refuse('amix inputs range',['m1.wav','m2.wav'],'amix=inputs=0',[],/out of range/,222);
    await refuse('unknown option',['m1.wav','m2.wav'],'amix=foo=1',[],/not found/,8);
    await refuse('timeline',['m1.wav','m2.wav'],'amix=enable=1',[],/timeline/,176);
    await refuse('normalize bool',['m1.wav','m2.wav'],'amix=normalize=maybe',[],/boolean/,234);
    await refuse('join map separator',['m1.wav','m2.wav'],'join=map=0.0',[],/separator/,234);
    await refuse('join missing channel',['m1.wav','m2.wav'],'join=map=0.FL-FL',[],/not present/,234);
    await refuse('join duplicate output',['m1.wav','m2.wav'],'join=map=0.0-FL|1.0-FL',[],/multiple maps/,234);
    await refuse('unmapped label',['m1.wav'],'asplit[a][b]',['-map','[a]'],/not mapped/,234);
    // Native accepts these; they stay unimplemented.
    await refuse('amerge layout mode',['m1.wav','m2.wav'],'amerge=layout_mode=reset',[],/layout_mode=legacy/,0);
    await refuse('weights SI postfix',['m1.wav','m2.wav'],'amix=weights=1k 2',[],/postfix/,0);
    await refuse('option expression',['m1.wav','m2.wav'],'amix=inputs=1+1',[],/integer constants/,0);
    await refuse('foreign filter',['m1.wav','m2.wav'],'amix,volume=0.5',[],/Unsupported filter in audio filter graph: volume/,0);
    await refuse('command filter',['m1.wav','m2.wav'],'[0]asendcmd=c=0 amix weights 1[x];[x][1]amix',[],/Unsupported filter in audio filter graph: asendcmd/,null);
    await refuse('input seek',['m1.wav','m2.wav'],'amix',[],/Unsupported input option/,null,['-cpuflags','0','-ss','0.1']);
    await refuse('output time',['m1.wav','m2.wav'],'amix',['-t','0.2'],/Unsupported output option/,0);
    await refuse('stream copy',['m1.wav','m2.wav'],'amix',['-c:a','copy'],/stream copy/,234);
    await refuse('two streams in one file',['m1.wav'],'asplit',[],/one audio stream per output file/,234);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
