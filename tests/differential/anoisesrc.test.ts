import {expect,it} from 'vitest';
import {rmSync} from 'node:fs';
import {compare,harness,referencePlatform,refusal} from '../helpers/audio-native.js';
const colors=['white','pink','brown','blue','violet','velvet'];
it.runIf(referencePlatform)('matches native f64 samples and framecrc for every colour, seeds across the 32-bit range, amplitudes, densities, frame sizes and rates',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-anoisesrc-');
  let compared=0,index=0;
  try{
    const sources=[...colors.flatMap(color=>[`anoisesrc=d=0.4:s=1:c=${color}`,`anoisesrc=d=0.25:c=${color}:s=4294967295:a=0.3:r=44100`,`anoisesrc=d=0.2:colour=${color}:seed=0:amplitude=0:n=257`]),
      'anoisesrc=d=0.3:s=123456789:c=velvet:density=0','anoisesrc=d=0.3:s=99:c=velvet:density=1:a=0.75','anoisesrc=d=0.3:s=5:c=velvet:density=0.123',
      'anoisesrc=d=1.5:s=2:c=pink:n=4096','anoisesrc=d=0.05:s=3:c=blue:n=1','anoisesrc=d=0.5:s=4:r=15','anoisesrc=d=0.3:s=6:r=192000:c=brown','anoisesrc=d=0.25:s=7:c=violet',
      'anoisesrc=d=250ms:s=8','anoisesrc=d=123456us:s=9:c=pink','anoisesrc=8000:0.5:0.3:blue:10:100:0.5','anoisesrc=r=11025:a=1:d=0.2:c=3+2:s=2147483648','anoisesrc=d=0.00001:s=1','anoisesrc=d=0.3:s=11:n=1024*2'];
    for(const source of sources){
      const raw=await compare(root,frontend,['-f','lavfi','-i',source,'-f','f64le'],`${index++}.f64`);
      expect(raw.ours.equals(raw.theirs),source).toBe(true);
      const crc=await compare(root,frontend,['-cpuflags','0','-f','lavfi','-i',source,'-c:a','pcm_f64le','-f','framecrc'],`${index++}.crc`);
      expect(crc.ours.toString(),source).toBe(crc.theirs.toString());compared+=2;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(2*(18+14));
},600000);
it.runIf(referencePlatform)('matches native through an infinite source bounded by input -t, output time selection, containers and downstream filters',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-anoisesrc-time-');
  let compared=0,index=0;
  try{
    const cases:[string[],string,string[]][]=[
      [['-t','0.7'],'anoisesrc=s=3',['-c:a','pcm_f64le','-f','framecrc']],[['-t','0.7'],'anoisesrc=s=3:n=500:c=pink',['-c:a','pcm_s16le','-f','wav']],
            [[],'anoisesrc=d=1:s=3:c=pink',['-t','0.33','-ss','0.1','-c:a','pcm_f64le','-f','framecrc']],[[],'anoisesrc=d=1:s=13',['-frames:a','3','-c:a','pcm_f64le','-f','framecrc']],
      [[],'anoisesrc=d=1:s=14:c=velvet',['-c:a','pcm_s16le','-f','s16le']],[[],'anoisesrc=d=0.5:s=15:c=violet',['-c:a','pcm_s32be','-f','au']],
      [[],'anoisesrc=d=1:s=3:c=pink',['-af','deesser=i=0.6:s=e','-c:a','pcm_f32le','-f','framecrc']],[[],'anoisesrc=d=1:s=16',['-af','aemphasis=type=riaa','-c:a','pcm_f64le','-f','framecrc']],
      [[],'anoisesrc=d=1:s=17:c=brown:r=44100',['-af','asetnsamples=1000,volume=0.5','-c:a','pcm_s16le','-f','framecrc']],[['-t','0.3'],'anoisesrc=s=18:c=blue:r=44100',['-af','aformat=s16','-c:a','pcm_s16le','-f','framecrc']]];
    for(const [input,source,output]of cases){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0',...input,'-f','lavfi','-i',source,...output],`${index++}.out`);
      expect(ours.equals(theirs),`${input.join(' ')} ${source} ${output.join(' ')}`).toBe(true);compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(10);
},600000);
it.runIf(referencePlatform)('refuses unbounded sources, other lavfi graphs and invalid options before output, beside native status',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-anoisesrc-refuse-');
  try{
    // [arguments, native status, our message]: an infinite source without input -t runs forever natively (bounded here by -t on
    // output, which native accepts).
    const cases:[string[],number,string][]=[
      [['-f','lavfi','-i','anoisesrc=s=1','-t','0.1'],0,'anoisesrc without a duration requires an input -t'],
      [['-f','lavfi','-i','sine=d=0.1'],0,'The lavfi input device (-f lavfi) is not implemented; use -filter_complex with the sine or anullsrc source and no input file'],
      // Native trims decoded frames after an input -ss on the unseekable lavfi device.
      [['-ss','0.05','-t','0.2','-f','lavfi','-i','anoisesrc=s=3:c=blue'],0,'Unsupported lavfi input option: -ss'],[['-to','0.2','-f','lavfi','-i','anoisesrc=d=1:s=3'],0,'Unsupported lavfi input option: -to'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:c=red'],234,'Unable to parse anoisesrc option c value red: Unsupported expression token or function'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:s=4294967296'],222,'Value 4294967296 for anoisesrc option s out of range [-1 - 4294967295]'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:r=14'],222,'Value 14 for anoisesrc option r out of range [15 - 2147483647]'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:a=1.5'],222,'Value 1.5 for anoisesrc option a out of range [0 - 1]'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:n=0'],222,'Value 0 for anoisesrc option n out of range [1 - 2147483647]'],
      [['-f','lavfi','-i','anoisesrc=d=-1'],222,'Value -1 for anoisesrc option d out of range [0 - 9223372036854775807]'],
      [['-f','lavfi','-i','anoisesrc=d=x'],234,'Unable to parse anoisesrc option d value x as a duration'],
      [['-f','lavfi','-i','anoisesrc=d=0.1:foo=1'],8,'Unsupported anoisesrc option: foo']];
    let index=0;
    for(const [args,status,message]of cases){
      const out=`${index++}.raw`,run=await refusal(root,frontend,[...args,'-f','f64le'],out);
      expect(run.status,`${args.join(' ')} ${run.stderr}`).toBe(status);
      expect(run.result.exitCode,args.join(' ')).not.toBe(0);expect(run.written,args.join(' ')).toBe(false);
      expect(run.result.diagnostics[0]?.message,args.join(' ')).toBe(message);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
