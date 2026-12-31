import {describe,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
const native=resolve('.build/reference/ffmpeg');
/** The reference build's scalar multiply-add contraction, probed independently through its stereo-to-mono matrix (tests/helpers/remix-profile.ts). */
const arithmetic=referenceRemixArithmetic();
const raws=[['u8',1],['s16le',2],['s32le',4],['f32le',4],['f64le',8]] as const;
const planarOf:Record<string,string>={u8:'u8p',s16le:'s16p',s32le:'s32p',f32le:'fltp',f64le:'dblp'};
/** Deterministic interleaved PCM: integer formats sweep every byte pattern with full-scale extremes, floating formats stay finite in [-1.2,1.2] and include -0. */
function fixture(raw:string,width:number,channels:number,samples:number):Uint8Array {
  const data=new Uint8Array(samples*channels*width),view=new DataView(data.buffer);
  for(let i=0;i<samples*channels;i++){
    if(raw==='f32le'||raw==='f64le'){const value=i===1?-0:Math.sin(i*0.731+(i%channels))*1.2*((i%17)/16);if(width===4)view.setFloat32(i*4,value,true);else view.setFloat64(i*8,value,true);continue;}
    const extreme=i%29===0?0xff:i%31===0?0x00:-1;
    for(let b=0;b<width;b++)view.setUint8(i*width+b,extreme>=0?(b===width-1?(extreme?0x7f:0x80):extreme):(i*73+b*151+37+(i%channels)*29)&255);
    if(raw==='u8'&&extreme>=0)view.setUint8(i,extreme?0xff:0);
  }
  return data;
}
async function harness(prefix:string,budget=1<<16){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
  return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend({remixArithmetic:arithmetic}),budget:{maxResidentBytes:1<<24,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:60000}})};
}
type Context=Awaited<ReturnType<typeof harness>>;
/** Runs native and ours on the same arguments ('/x' names a file in the root); returns native's output after asserting byte equality. */
async function compare(context:Context,before:readonly string[],after:readonly string[],out:string,label:string):Promise<Buffer> {
  const local=(arg:string)=>arg.startsWith('/')?join(context.root,arg.slice(1)):arg,reference=join(context.root,`native-${out.slice(1)}`);
  execFileSync(native,['-v','error','-y','-filter_threads','1',...before.map(local),...after,reference],{maxBuffer:1<<26});
  const result=await context.frontend.exec([...before,...after,out]);
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  const expected=readFileSync(reference),actual=readFileSync(local(out));
  expect(actual.equals(expected),label).toBe(true);
  return expected;
}
/** [input channels, pan spec]: downmixes, upmixes, swaps, extraction, renormalization, clipping and wrapping gains, the 6/8-to-2 kernels and every output layout form. */
const specs:readonly (readonly [number,string])[]=[
  [2,'pan=mono|c0=0.5*c0+0.5*c1'],[2,'pan=mono|c0<c0+c1'],[2,'pan=mono| c0 = 0.25 * c0 + 0.75 c1 '],[2,'pan=stereo|c0=c1|c1=c0'],[2,'pan=mono|c0=c1'],[2,'pan=stereo|c0=c0'],
  [2,'pan=stereo|FL=FR|FR=FL'],[2,'pan=stereo|c0=0.7*c0-0.3*c1|c1=-0.3*c0+0.7*c1'],[2,'pan=stereo|c0<c0+c1|c1<c0-c1'],[2,'pan=1c|c0=2*c0'],[2,'pan=mono|c0=1.5*c0+1.5*c1'],
  [2,'pan=mono|c0=-0.5*c1+c0'],[2,'pan=mono|c0=c0-c1'],[2,'pan=stereo|c0=0.6*c0|c1=0.6*c1'],[2,'pan=3C|c0=c0|c1=c1|c2=0.5*c0+0.5*c1'],[2,'pan=FL+FC|FL=FL|FC=0.5*FL+0.5*FR'],
  [2,'pan=5.1|FL=FL|FR=FR|FC<FL+FR|LFE=0.1*FL+0.1*FR|BL=0.5*FL|BR=0.5*FR'],[2,'pan=2|c0=c0+c1'],[2,'pan=0x7|c0=c0|c1=c1|c2=0.5*c0+0.5*c1'],[2,'pan=args=stereo|c0=c1|c1=c0'],
  [2,'pan=mono|c0=FC'],[2,'pan=stereo|c0=c0+c5|c1=c1'],[2,'pan=mono|c0<1e-6*c0'],[2,'pan=stereo'],
  [1,'pan=stereo|c0=c0|c1=0.5*c0'],[1,'pan=stereo|c0=c0|c1=c0'],
  [6,'pan=stereo|FL<FL+0.5*FC+0.6*BL+0.6*SL|FR<FR+0.5*FC+0.6*BR+0.6*SR'],[6,'pan=stereo|c0=c0+0.707*c2+0.707*c4|c1=c1+0.707*c2+0.707*c5'],
  [6,'pan=stereo|c0=0.4*c0+0.3*c2+0.3*c4|c1=0.4*c1+0.3*c2+0.3*c5'],[6,'pan=stereo|c0=0.5*c0+0.2*c2+0.3*c4|c1=0.5*c1+0.1*c2+0.3*c5'],
  [6,'pan=mono|c0=c0+c1+c2+c3+c4+c5'],[6,'pan=mono|c0=0.2*c0+0.2*c1+0.2*c2+0.1*c3+0.15*c4+0.15*c5'],[6,'pan=2.1|c0=c0|c1=c1|c2=c3'],[6,'pan=stereo|c0=c0+c2+c3+c4|c1=c1+c2+c3+c5'],
  [8,'pan=stereo|c0=0.3*c0+0.2*c2+0.1*c3+0.2*c4+0.2*c6|c1=0.3*c1+0.2*c2+0.1*c3+0.2*c5+0.2*c7'],[8,'pan=stereo|FL<FL+FC+LFE+BL+SL|FR<FR+FC+LFE+BR+SR'],
  [3,'pan=stereo|c0=c0+0.5*c2|c1=c1+0.5*c2'],[4,'pan=mono|c0=0.25*c0+0.25*c1+0.25*c2+0.25*c3']
];
describe('pan against native',()=>{
  it('matches native raw bytes for every spec on packed and planar u8/s16/s32/flt/dbl input',async()=>{
    const context=await harness('edgeffmpeg-pan-raw-');let index=0,compared=0;
    try{
      for(const [raw,width]of raws)for(const channels of [1,2,3,4,6,8]){
        writeFileSync(join(context.root,`${raw}-${channels}.raw`),fixture(raw,width,channels,1501));
        for(const [inputs,spec]of specs.filter(([count])=>count===channels))for(const planar of [false,true]){
          const filter=planar?`aformat=${planarOf[raw]},${spec}`:spec;
          await compare(context,['-cpuflags','0','-f',raw,'-ar','8000','-ac',String(inputs),'-i',`/${raw}-${channels}.raw`],['-af',filter,'-f',raw],`/${index++}.raw`,`${raw} ${filter}`);compared++;
        }
      }
    }finally{rmSync(context.root,{recursive:true,force:true});}
    expect(compared).toBe(raws.length*specs.length*2);
  },600000);
  it('matches native framecrc, WAV, W64, AIFF and AU headers and bytes, composed chains, time selection and an equal -ac',async()=>{
    const context=await harness('edgeffmpeg-pan-mux-');let index=0,compared=0;
    try{
      const groups:readonly (readonly [string,number,number,readonly string[]])[]=[
        ['s16le',2,2,['pan=5.1|c0=c0|c1=c1|c2=0.5*c0+0.5*c1|c3=0.1*c0|c4=c0|c5=c1','pan=FL+FC|FL=FL|FC=0.5*FL+0.5*FR','pan=3C|c0=c0|c1=c1|c2=c0','pan=mono|c0=0.5*c0+0.5*c1']],
        ['f32le',4,2,['pan=5.1|c0=c0|c1=c1|c2=0.5*c0+0.5*c1|c3=0.1*c0|c4=c0|c5=c1','pan=mono|c0=0.5*c0+0.5*c1']],
        ['s16le',2,6,['pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR','pan=quad|c0=c0|c1=c1|c2=c4|c3=c5']],
        ['f64le',8,6,['pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR']]
      ];
      for(const [raw,width,channels,filters]of groups){
        writeFileSync(join(context.root,'input'),fixture(raw,width,channels,2203));
        const input=['-cpuflags','0','-f',raw,'-ar','8000','-ac',String(channels),'-i','/input'];
        for(const filter of filters){
          // AIFF writes named CHAN tags for multichannel layouts natively; the AIFF muxer writes bitmaps (docs/contributing/aiff-support.md), so it is compared up to two channels.
          for(const muxer of ['framecrc','wav','w64','au',...(/^pan=(?:5\.1|quad)\|/.test(filter)?[]:['aiff'])]){await compare(context,input,['-af',filter,'-bitexact','-f',muxer],`/${index++}.${muxer}`,`${raw} ${filter} ${muxer}`);compared++;}
          const composed=[`asetnsamples=7:p=0,${filter}`,`${filter},asetnsamples=500:p=1`,`${filter},${raw==='s16le'?'aformat=s16':raw==='f64le'?'volume=0.5:precision=double':'volume=0.5'}`,`volume=0.5,${filter}`,`${filter},aformat=${planarOf[raw]}`,`apad=pad_len=9,${filter}`,`${filter},pan=mono|c0=0.5*c0+0.5*c1`,`pan=5.1|c0=c0|c1=c1|c2=c0|c3=c1|c4=c0|c5=c1,${filter}`];
          for(const chain of composed){await compare(context,input,['-af',chain,'-bitexact','-f','framecrc'],`/${index++}.crc`,`${raw} ${chain}`);compared++;}
          for(const [before,after]of [[[],['-ss','0.05','-t','0.1']],[[],['-frames:a','2']],[[],['-t','0.0123']],[['-ss','0.01','-t','0.2'],[]],[['-ss','0.02'],['-ss','0.01','-t','0.05']]] as const){
            await compare(context,[...before,...input],['-af',`asetnsamples=333:p=0,${filter}`,...after,'-bitexact','-f','framecrc'],`/${index++}.crc`,`${raw} ${filter} ${before.join(' ')}/${after.join(' ')}`);compared++;
          }
          for(const codec of ['pcm_f32le','pcm_s16le','pcm_s32le']){await compare(context,input,['-af',filter,'-c:a',codec,'-f','framecrc'],`/${index++}.crc`,`${raw} ${filter} ${codec}`);compared++;}
        }
      }
      // pan's output layout as the default for its count: -ac may restate it.
      writeFileSync(join(context.root,'input'),fixture('s16le',2,2,700));
      for(const [filter,count]of [['pan=stereo|c0=c1|c1=c0','2'],['pan=mono|c0=0.5*c0+0.5*c1','1'],['pan=5.1|c0=c0|c1=c1','6']] as const){await compare(context,['-f','s16le','-ar','8000','-ac','2','-i','/input'],['-af',filter,'-ac',count,'-f','wav'],`/${index++}.wav`,`${filter} -ac ${count}`);compared++;}
      // A channel-preserving filter after pan sees pan's output layout.
      await compare(context,['-f','s16le','-ar','8000','-ac','2','-i','/input'],['-af','pan=stereo|c0=0.3*c0+0.7*c1|c1=c0,channelmap=1|0','-f','s16le'],`/${index++}.raw`,'pan,channelmap');compared++;
    }finally{rmSync(context.root,{recursive:true,force:true});}
    expect(compared).toBe(9*(5+8+5+3)-3+4);
  },600000);
  it('renumbers named channels against WAV masks and unguessed layouts, and picks the 5.1/7.1 kernels on the input layout',async()=>{
    const context=await harness('edgeffmpeg-pan-layout-');let index=0,compared=0;
    try{
      const cases:readonly (readonly [string,number,string,readonly string[]])[]=[
        ['s16le',6,'5.1(side)',['pan=stereo|FL<FL+0.5*FC+0.6*SL+0.6*BL|FR<FR+0.5*FC+0.6*SR+0.6*BR','pan=stereo|c0=c0+0.707*c2+0.707*c4|c1=c1+0.707*c2+0.707*c5','pan=mono|c0=0.5*SL+0.5*SR']],
        ['f32le',6,'5.1(side)',['pan=stereo|FL<FL+0.5*FC+0.6*SL|FR<FR+0.5*FC+0.6*SR','pan=stereo|c0=0.5*c0+0.2*c2+0.3*c4|c1=0.5*c1+0.2*c2+0.3*c5']],
        ['s16le',6,'5.1',['pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR']],
        ['s16le',6,'hexagonal',['pan=stereo|FL<FL+0.5*FC+0.6*BL+0.3*BC|FR<FR+0.5*FC+0.6*BR+0.3*BC','pan=mono|c0=BC']],
        ['s16le',8,'7.1',['pan=stereo|c0=0.3*c0+0.2*c2+0.1*c3+0.2*c4+0.2*c6|c1=0.3*c1+0.2*c2+0.1*c3+0.2*c5+0.2*c7','pan=stereo|FL<FL+FC+LFE+BL+SL|FR<FR+FC+LFE+BR+SR']],
        ['f64le',8,'7.1',['pan=stereo|c0=0.3*c0+0.2*c2+0.1*c3+0.2*c4+0.2*c6|c1=0.3*c1+0.2*c2+0.1*c3+0.2*c5+0.2*c7']],
        ['s16le',2,'FL+FC',['pan=mono|c0=0.5*FL+0.5*FC','pan=stereo|FL=0.5*FC|FR=FL+FC']],
        ['s16le',3,'3.0(back)',['pan=stereo|FL<FL+BC|FR<FR+BC']]
      ];
      for(const [raw,channels,layout,filters]of cases){
        writeFileSync(join(context.root,'input.raw'),fixture(raw,raw==='f64le'?8:raw==='f32le'?4:2,channels,1301));
        execFileSync(native,['-v','error','-y','-f',raw,'-ar','8000','-ch_layout',layout,'-i',join(context.root,'input.raw'),'-c:a','copy',join(context.root,'input.wav')]);
        for(const filter of filters){await compare(context,['-cpuflags','0','-i','/input.wav'],['-af',filter,'-bitexact','-f','wav'],`/${index++}.wav`,`${layout} ${filter}`);compared++;}
      }
      // -guess_layout_max 0: an unspecified input order keeps named gains at their channel ids and compares as the default layout for the kernels.
      writeFileSync(join(context.root,'six.raw'),fixture('s16le',2,6,1301));
      for(const filter of ['pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR','pan=stereo|c0=c0+0.707*c2+0.707*c4|c1=c1+0.707*c2+0.707*c5','pan=mono|c0=c5']){
        await compare(context,['-guess_layout_max','0','-f','s16le','-ar','8000','-ac','6','-i','/six.raw'],['-af',filter,'-bitexact','-f','framecrc'],`/${index++}.crc`,`unguessed ${filter}`);compared++;
      }
    }finally{rmSync(context.root,{recursive:true,force:true});}
    expect(compared).toBe(14+3);
  },300000);
  it('reports native init errors with native messages and refuses out-of-scope forms before output',async()=>{
    const context=await harness('edgeffmpeg-pan-refuse-');let index=0;
    try{
      writeFileSync(join(context.root,'two.raw'),fixture('s16le',2,2,300));writeFileSync(join(context.root,'three.raw'),fixture('s16le',2,3,300));
      // [input channels, filter, native exit status]: our message is native's error line (234 EINVAL, 176 AVERROR_PATCHWELCOME).
      const errors:readonly (readonly [number,string,number])[]=[
        [2,'pan',234],[2,'pan=',234],[2,'pan=|',234],[2,'pan=foo|c0=c0',234],[2,'pan=65c|c0=c0',234],[2,'pan=9c|c0=c0',234],[2,'pan=65C|c0=c0',176],
        [2,'pan=stereo|XX=c0',234],[2,'pan=stereo|LFEFOOBARX=c0',234],[2,'pan=stereo|c0=c0+FL',234],[2,'pan=stereo|c2=c0',234],[2,'pan=stereo|FC=c0',234],[2,'pan=stereo|c0=c0|c0=c1',234],
        [2,'pan=stereo|c0=c0+c0',234],[2,'pan=stereo|c0=c0*c1',234],[2,'pan=stereo|c0=c64',234],[2,'pan=stereo|c0=',234],[2,'pan=stereo|c0=0.5',234],[2,'pan=stereo|c0 c0',234],
        [2,'pan=stereo|c0=c0 c1',234],[2,'pan=mono|c0=-c0',234],[2,'pan=mono|c0=c0--c1',234],[2,'pan=stereo|c0=c-1',234],[2,'pan=stereo|c0=AMBI',176],[2,'pan=stereo|c0=UNK',176],
        [2,'pan=stereo|c0=UNSD',176],[2,'pan=stereo|c0=USR5',234],[2,'pan=stereo|c0=c0|c1=c1|c2=c0',234],[2,'pan=FL+FL|c0=c0',234],[2,'pan=stereo|c0:c0',234],[2,'pan=stereo|c0=c0+c1+c2*c3',234]
      ];
      for(const [channels,filter,status]of errors){
        const input=['-f','s16le','-ar','8000','-ac',String(channels),'-i',channels===2?'/two.raw':'/three.raw'],output=['-af',filter,'-f','s16le'];
        const run=spawnSync(native,['-v','error',...input.map(arg=>arg.startsWith('/')?join(context.root,arg.slice(1)):arg),...output,'-']);
        expect(run.status,filter).toBe(status);
        const message=run.stderr.toString().split('\n')[0]!.replace(/^(?:\[[^\]]+\] )+/,'');
        const out=`/${index++}.raw`,result=await context.frontend.exec([...input,...output,out]);
        expect(result.exitCode,filter).not.toBe(0);expect(result.diagnostics[0]?.message,filter).toBe(message);expect(existsSync(join(context.root,out.slice(1))),filter).toBe(false);
      }
      // [input channels, filter, extra output args, our message, native status]: native runs these (or fails only when it configures the graph); this port refuses them before output.
      const refusals:readonly (readonly [number,string,readonly string[],string,number?])[]=[
        [2,'pan=mono|c0=inf*c0',[],'Non-finite pan gains are not implemented'],[2,'pan=mono|c0=1e400*c0',[],'Non-finite pan gains are not implemented'],
        [2,'pan=mono|c0=0x10*c0',[],'Unsupported pan gain syntax: 0x10*c0'],[2,'pan=mono|c0=40000*c0',[],'pan gains above 32768 in magnitude are not implemented'],
        [2,'pan=FR+FL|c0=c1|c1=c0',[],'Unsupported pan output layout: FR+FL'],[2,'pan=FL+FR@x|c0=c0',[],'Unsupported pan output layout: FL+FR@x'],
        [2,'pan=ambisonic 1|c0=c0',[],'Unsupported pan output layout: ambisonic 1'],[2,'pan=22.2|c0=c0',[],'pan output layouts with channels above bit 31 are not implemented: 22.2'],
        [2,"pan='stereo|c0=c1'",[],'Quoted or escaped pan options are not implemented'],
        [2,'pan=stereo|c0=c1',['-ar','16000'],'pan with sample rate conversion is not implemented'],
        [2,'pan=mono|c0=c1',['-ac','2'],'Channel conversion after a channel-changing filter is not implemented'],
        [2,'pan=FL+FC|c0=c1|c1=0.5*c0',['-ac','2'],'Channel conversion after a channel-changing filter is not implemented',234],
        [3,'pan=3.0|c0=c0|c1=c1|c2=c2',[],"pan channel mapping from unspecified to 3.0 adds swresample's automatic matrix, which is not implemented"]
      ];
      for(const [channels,filter,after,message,status=0]of refusals){
        const input=['-f','s16le','-ar','8000','-ac',String(channels),'-i',channels===2?'/two.raw':'/three.raw'],output=['-af',filter,...after,'-f','s16le'];
        expect(spawnSync(native,['-v','error',...input.map(arg=>arg.startsWith('/')?join(context.root,arg.slice(1)):arg),...output,'-']).status,filter).toBe(status);
        const out=`/${index++}.raw`,result=await context.frontend.exec([...input,...output,out]);
        expect(result.exitCode,filter).not.toBe(0);expect(result.diagnostics[0]?.message,filter).toBe(message);expect(existsSync(join(context.root,out.slice(1))),filter).toBe(false);
      }
      // Native encodes pan's output as adpcm_ima_wav; this port refuses the channel-changing filter before that encoder.
      {
        const input=['-f','s16le','-ar','8000','-ac','2','-i','/two.raw'],output=['-af','pan=mono|c0=c1','-c:a','adpcm_ima_wav','-f','wav'];
        expect(spawnSync(native,['-v','error',...input.map(arg=>arg.startsWith('/')?join(context.root,arg.slice(1)):arg),...output,'-']).status).toBe(0);
        const out=`/${index++}.wav`,result=await context.frontend.exec([...input,...output,out]);
        expect(result.exitCode).not.toBe(0);expect(result.diagnostics[0]?.message).toBe('adpcm_ima_wav output after a channel-changing filter is not implemented');expect(existsSync(join(context.root,out.slice(1)))).toBe(false);
      }
    }finally{rmSync(context.root,{recursive:true,force:true});}
  },120000);
});
