import {expect} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
/** Shared harness of the alimiter and compand differential suites: native-generated sine/amix/join sources and byte comparisons with the pinned reference. */
export const native=resolve('.build/reference/ffmpeg');
/** The reference links the host libsystem_m; both ports restate the macOS arm64 routines, so byte parity is asserted on that host only. */
export const darwinArm64=process.platform==='darwin'&&process.arch==='arm64';
/** Sources written by the reference from lavfi sine generators: mono s16, a loud two-sine amix in stereo s16, a 5.1 join in f32,
 * an over-full-scale stereo amix in f64 and an s32 mono sine. */
export const sources:readonly (readonly [string,readonly string[]])[]=[
  ['mono.wav',['-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=0.5,volume=7','-c:a','pcm_s16le']],
  ['stereo.wav',['-filter_complex','sine=f=300:r=22050:d=0.6[a];sine=f=1234:r=22050:d=0.6,volume=9[b];[a][b]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo','-c:a','pcm_s16le']],
  ['surround.wav',['-filter_complex','sine=f=220:r=48000:d=0.4[a];sine=f=330:r=48000:d=0.4,volume=5[b];sine=f=550:r=48000:d=0.4,volume=3[c];sine=f=110:r=48000:d=0.4,volume=8[d];sine=f=660:r=48000:d=0.4[e];sine=f=880:r=48000:d=0.4,volume=2[f];[a][b][c][d][e][f]join=inputs=6:channel_layout=5.1','-c:a','pcm_f32le']],
  ['loud.wav',['-filter_complex','sine=f=97:r=8000:d=0.9,volume=12[a];sine=f=1500:r=8000:d=0.9,volume=3[b];[a][b]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo:sample_fmts=dbl','-c:a','pcm_f64le']],
  ['s32.wav',['-f','lavfi','-i','sine=frequency=1000:sample_rate=16000:duration=0.3,volume=6','-c:a','pcm_s32le']]
];
/** Sample rate and channel count of each source. */
export const sourceFormats:Readonly<Record<string,readonly [number,number]>>={'mono.wav':[44100,1],'stereo.wav':[22050,2],'surround.wav':[48000,6],'loud.wav':[8000,2],'s32.wav':[16000,1]};
/** File outputs compared byte for byte: raw f64le and seekable s16/f32/f64 WAV. */
export const fileOutputs:readonly (readonly [string,readonly string[]])[]=[['f64',['-c:a','pcm_f64le','-f','f64le']],['s16.wav',['-c:a','pcm_s16le','-bitexact','-f','wav']],['f32.wav',['-c:a','pcm_f32le','-bitexact','-f','wav']],['f64.wav',['-c:a','pcm_f64le','-bitexact','-f','wav']]];
export async function harness(prefix:string,budget=1<<24,resident=1<<26){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:budget,maxWriteBytes:budget});
  const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:resident,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:300000}});
  let index=0,compared=0,refused=0;
  const generate=(names:readonly string[]=sources.map(([name])=>name))=>{for(const [name,args]of sources)if(names.includes(name))execFileSync(native,['-v','error','-y',...args,join(root,name)]);};
  /** Runs the same arguments through the reference (into a file) and EdgeFFmpeg and requires identical bytes. */
  const compare=async(before:readonly string[],input:string,after:readonly string[],label:string)=>{
    const name=`/${index++}.out`,reference=join(root,`reference${name.slice(1)}`);
    execFileSync(native,['-v','error','-y','-cpuflags','0',...before,'-i',join(root,input),...after,reference],{maxBuffer:1<<26});
    const result=await frontend.exec(['-cpuflags','0',...before,'-i',`/${input}`,...after,name]);
    expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
    const got=readFileSync(join(root,name.slice(1))),want=readFileSync(reference);
    expect(got.length,label).toBe(want.length);
    expect(got.equals(want),label).toBe(true);compared++;
  };
  /** Native status plus EdgeFFmpeg's refusal: a non-zero exit, a last diagnostic matching `message` and no output file. */
  const refuse=async(before:readonly string[],input:string,after:readonly string[],message:RegExp)=>{
    const name=`/${index++}.out`,status=spawnSync(native,['-v','error','-y',...before,'-i',join(root,input),...after,join(root,`native${name.slice(1)}`)]).status;
    const result=await frontend.exec([...before,'-i',`/${input}`,...after,name]);
    expect(result.exitCode,after.join(' ')).not.toBe(0);
    expect(result.diagnostics.at(-1)?.message,after.join(' ')).toMatch(message);
    expect(existsSync(join(root,name.slice(1))),after.join(' ')).toBe(false);refused++;
    return status;
  };
  /** Samples in the first packet the reference demuxer reads from `input` (its input frame size). */
  const firstPacket=(input:string)=>Number(execFileSync(native,['-v','error','-i',join(root,input),'-c','copy','-f','framecrc','-']).toString().split('\n').find(line=>/^0,/.test(line))!.split(',')[3]);
  return {root,frontend,generate,compare,refuse,firstPacket,totals:()=>({compared,refused}),dispose:()=>rmSync(root,{recursive:true,force:true})};
}
