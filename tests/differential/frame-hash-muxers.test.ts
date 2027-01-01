import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,writeFileSync,readFileSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
const muxers=['framemd5','framehash'] as const;
const codecs=['pcm_u8','pcm_s8','pcm_s16le','pcm_s16be','pcm_u16le','pcm_u16be','pcm_s24le','pcm_s24be','pcm_u24le','pcm_u24be','pcm_s32le','pcm_s32be','pcm_u32le','pcm_u32be','pcm_f32le','pcm_f32be','pcm_f64le','pcm_f64be','pcm_alaw','pcm_mulaw'] as const;
const rawFormat=(codec:string)=>codec==='pcm_alaw'?'alaw':codec==='pcm_mulaw'?'mulaw':codec.slice(4);
const budget={maxResidentBytes:65536,maxBufferBytes:128,maxPendingPackets:2,maxCpuTimeMs:1000};
function checkReference(){
  const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};expect(metadata.commit).toBe(lock.commit);
  const listing=execFileSync(native,['-v','error','-muxers'],{encoding:'utf8'});for(const name of [...muxers,'null'])expect(listing).toMatch(new RegExp(`E\\s+${name}\\s`));
}
function synth(samples:number,channels:number,seed:number):Uint8Array{const bytes=new Uint8Array(samples*channels*2),view=new DataView(bytes.buffer);for(let i=0;i<samples*channels;i++)view.setInt16(i*2,(i*3137+seed*7919)%65536-32768,true);return bytes;}
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:128,maxWriteBytes:128});
  // asetpts feeds whole Native input frames (4096 stereo samples here), which needs a larger payload buffer and read size.
  const wide=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:128});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget}),framed:new FFmpeg({filesystem:wide,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:1<<20,maxBufferBytes:65536}})};
}
it('matches native framemd5 and framehash files for every PCM codec channel count rate and length',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-framehash-matrix-');
  try{
    let compared=0;
    for(const channels of [1,2,6])for(const rate of [8000,44100])for(const samples of [0,1,4097]){
      const input=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,rate+channels));
      const args=['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i'];
      for(const codec of codecs){
        // Odd cases are bitexact (no #software line); even cases keep native's Lavf identification line.
        const name=`${codec}-${channels}-${rate}-${samples}`,bitexact=(compared/2)%2===1?['-bitexact']:[],outputs=muxers.flatMap(muxer=>['-c:a',codec,...bitexact,'-f',muxer,join(root,`${name}.native.${muxer}`)]);
        execFileSync(native,['-v','error','-y',...args,join(root,input),...outputs],{timeout:30000});
        for(const muxer of muxers){
          const out=`/${name}.${muxer}`,result=await ffmpeg.exec([...args,`/${input}`,'-c:a',codec,...bitexact,'-f',muxer,out]);
          expect(result.exitCode,`${name}/${muxer} ${JSON.stringify(result.diagnostics)}`).toBe(0);
          expect(readFileSync(join(root,out.slice(1)),'utf8'),`${name}/${muxer}`).toBe(readFileSync(join(root,`${name}.native.${muxer}`),'utf8'));compared++;
        }
      }
    }
    expect(compared).toBe(720);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native framemd5 and framehash files after volume filtering time and frame limits retiming and stream copy',async()=>{
  checkReference();const {root,ffmpeg,framed}=await setup('edgeffmpeg-framehash-profiles-');
  try{
    writeFileSync(join(root,'in.raw'),synth(9000,2,3));let compared=0;
    for(const codec of ['pcm_s16le','pcm_s24be','pcm_f32le','pcm_mulaw','pcm_u8'])execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a',codec,'-f',rawFormat(codec),join(root,`in.${codec}`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s24le','-bitexact',join(root,'in.wav')]);
    const profiles:{readonly label:string;readonly before:readonly string[];readonly input:string;readonly after:readonly string[]}[]=[
      {label:'volume',before:['-cpuflags','0','-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-af','volume=0.5']},
      {label:'volume-f32',before:['-cpuflags','0','-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-af','volume=0.5:precision=fixed','-c:a','pcm_f32be']},
      {label:'t',before:['-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-t','0.05']},
      {label:'frames',before:['-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-frames:a','3','-c:a','pcm_s32le']},
      {label:'ss-t',before:['-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-ss','0.01','-t','0.1']},
      {label:'asetpts',before:['-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-af','asetpts=N*2']},
      {label:'asetpts-back',before:['-f','s16le','-ar','44100','-ac','2'],input:'in.raw',after:['-af','asetpts=if(eq(N\\,1)\\,0\\,PTS)']},
      {label:'wav-copy',before:[],input:'in.wav',after:['-c:a','copy']},
      {label:'wav-copy-t',before:[],input:'in.wav',after:['-t','0.1','-c:a','copy']},
      {label:'wav-decode',before:[],input:'in.wav',after:[]},
      ...(['pcm_s16le','pcm_s24be','pcm_f32le','pcm_mulaw','pcm_u8'] as const).map(codec=>({label:`copy-${codec}`,before:['-f',rawFormat(codec),'-ar','44100','-ac','2'],input:`in.${codec}`,after:['-c:a','copy']}))
    ];
    for(const profile of profiles)for(const muxer of muxers){
      const out=`/${profile.label}.${muxer}`,nativePath=join(root,`native-${profile.label}.${muxer}`);
      execFileSync(native,['-v','error','-y',...profile.before,'-i',join(root,profile.input),...profile.after,'-f',muxer,nativePath],{timeout:30000});
      const result=await (profile.label.startsWith('asetpts')?framed:ffmpeg).exec([...profile.before,'-i',`/${profile.input}`,...profile.after,'-f',muxer,out]);
      expect(result.exitCode,`${profile.label}/${muxer} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(join(root,out.slice(1)),'utf8'),`${profile.label}/${muxer}`).toBe(readFileSync(nativePath,'utf8'));compared++;
    }
    expect(compared).toBe(30);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native -hash for every implemented digest on every hashing muxer, case-insensitively',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-framehash-algorithms-');
  try{
    let compared=0;
    for(const [samples,channels] of [[0,1],[4097,2]] as const){
      writeFileSync(join(root,`in-${samples}.raw`),synth(samples,channels,5));
      for(const value of ['md5','sha160','sha224','sha256','crc32','adler32','SHA256','Md5','ADLER32','Crc32'])for(const muxer of ['md5','hash','streamhash','framemd5','framehash']){
        const name=`${muxer}-${value}-${samples}`,nativePath=join(root,`native-${name}`);
        execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac',String(channels),'-i',join(root,`in-${samples}.raw`),'-c:a','pcm_s24le','-hash',value,'-bitexact','-f',muxer,nativePath],{timeout:30000});
        // The last -hash wins in native's AVOption dictionary.
        const result=await ffmpeg.exec(['-f','s16le','-ar','8000','-ac',String(channels),'-i',`/in-${samples}.raw`,'-c:a','pcm_s24le','-hash','sha224','-hash',value,'-bitexact','-f',muxer,`/${name}`]);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(join(root,name),'utf8'),name).toBe(readFileSync(nativePath,'utf8'));compared++;
      }
    }
    expect(compared).toBe(100);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses unported digests before output, and unknown names with native exit status but no output file',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-framehash-refusals-');
  try{
    writeFileSync(join(root,'in.raw'),synth(100,1,1));let checked=0;
    for(const muxer of ['md5','hash','streamhash','framemd5','framehash'] as const){
      for(const value of ['murmur3','ripemd160','sha384','sha512','SHA512/256']){
        const nativePath=join(root,`native-${muxer}-${value.replace('/','_')}`),nativeRun=spawnSync(native,['-v','error','-y','-f','s16le','-i',join(root,'in.raw'),'-hash',value,'-f',muxer,nativePath],{encoding:'utf8',timeout:30000});
        expect(nativeRun.status,`${muxer}/${value} ${nativeRun.stderr}`).toBe(0);expect(readFileSync(nativePath,'utf8')).toContain(value.toUpperCase().replace('MURMUR3','murmur3'));
        const out=`/${muxer}-${value.replace('/','_')}`,result=await ffmpeg.exec(['-f','s16le','-i','/in.raw','-hash',value,'-f',muxer,out]);
        expect(result.exitCode).toBe(1);expect(result.diagnostics.at(-1)).toMatchObject({code:'invalid-arguments',message:`Unsupported -hash algorithm: ${value} (implemented: md5, sha160, sha224, sha256, crc32, adler32)`});expect(existsSync(join(root,out.slice(1)))).toBe(false);checked++;
      }
      for(const value of ['foo','','sha-256']){
        // Native fails in write_header (av_hash_alloc: AVERROR(EINVAL)) after creating an empty file; Edge refuses before the output exists.
        const nativePath=join(root,`native-${muxer}-bad-${value}`),nativeRun=spawnSync(native,['-v','error','-y','-f','s16le','-i',join(root,'in.raw'),'-hash',value,'-f',muxer,nativePath],{encoding:'utf8',timeout:30000});
        expect(nativeRun.status,`${muxer}/${value}`).toBe(234);expect(readFileSync(nativePath).length).toBe(0);
        const out=`/${muxer}-bad-${value}`,result=await ffmpeg.exec(['-f','s16le','-i','/in.raw','-hash',value,'-f',muxer,out]);
        expect(result.exitCode).toBe(234);expect(result.diagnostics.at(-1)).toMatchObject({code:'invalid-arguments',message:`Invalid -hash algorithm for the ${muxer} muxer: ${value}`});expect(existsSync(join(root,out.slice(1)))).toBe(false);checked++;
      }
    }
    expect(checked).toBe(40);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native null muxer exit codes and never creates or checks the output',async()=>{
  checkReference();const {root,ffmpeg,framed}=await setup('edgeffmpeg-null-');
  try{
    writeFileSync(join(root,'in.raw'),synth(4097,2,9));writeFileSync(join(root,'empty.raw'),new Uint8Array());writeFileSync(join(root,'exists'),'keep');
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s24le','-bitexact',join(root,'in.wav')]);
    const before=readdirSync(root).sort();let checked=0;
    const cases:{readonly label:string;readonly args:readonly string[];readonly input:string;readonly target:string}[]=[
      {label:'dash',args:['-y'],input:'in.raw',target:'-'},
      {label:'dev-null',args:['-y'],input:'in.raw',target:'/dev/null'},
      {label:'missing-dir',args:['-y'],input:'in.raw',target:'missing/dir/out'},
      {label:'existing-n',args:['-n'],input:'in.raw',target:'exists'},
      {label:'existing-no-flag',args:[],input:'in.raw',target:'exists'},
      {label:'both-y-n',args:['-y','-n'],input:'in.raw',target:'-'},
      {label:'same-as-input',args:['-y'],input:'in.raw',target:'in.raw'},
      {label:'empty',args:['-y'],input:'empty.raw',target:'-'},
      {label:'codec-f64be',args:['-y'],input:'in.raw',target:'-',},
      {label:'volume',args:['-y','-cpuflags','0'],input:'in.raw',target:'-'},
      {label:'frames-t',args:['-y'],input:'in.raw',target:'-'},
      {label:'asetpts',args:['-y'],input:'in.raw',target:'-'},
      {label:'wav-copy',args:['-y'],input:'in.wav',target:'-'},
      {label:'wav-decode',args:['-y'],input:'in.wav',target:'-'}
    ];
    const extra:Record<string,readonly string[]>={'codec-f64be':['-c:a','pcm_f64be'],volume:['-af','volume=0.25'],'frames-t':['-t','0.05','-frames:a','2'],asetpts:['-af','asetpts=N*2'],'wav-copy':['-c:a','copy']};
    for(const entry of cases){
      const declared=entry.input.endsWith('.raw')?['-f','s16le','-ar','44100','-ac','2']:[],after=[...(extra[entry.label]??[]),'-f','null'];
      const nativeTarget=entry.target==='-'||entry.target==='/dev/null'?entry.target:join(root,entry.target);
      const nativeRun=spawnSync(native,['-v','error',...entry.args,...declared,'-i',join(root,entry.input),...after,nativeTarget],{encoding:'utf8',timeout:30000,input:''});
      const edgeTarget=entry.target==='-'||entry.target==='/dev/null'||entry.target.includes('/')?entry.target:`/${entry.target}`;
      const result=await (entry.label==='asetpts'?framed:ffmpeg).exec([...entry.args,...declared,'-i',`/${entry.input}`,...after,edgeTarget]);
      expect(nativeRun.status,`${entry.label} ${nativeRun.stderr}`).toBe(0);expect(nativeRun.stdout).toBe('');
      expect(result.exitCode,`${entry.label} ${JSON.stringify(result.diagnostics)}`).toBe(nativeRun.status);expect(result.outputs).toEqual([]);expect(result.diagnostics).toEqual([]);
      expect(readdirSync(root).sort(),entry.label).toEqual(before);expect(readFileSync(join(root,'exists'),'utf8')).toBe('keep');checked++;
    }
    // FLAC and video inputs stay refused for the new muxers, before any output.
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),join(root,'in.flac')]);
    writeFileSync(join(root,'in.gray'),new Uint8Array(40*30*2));
    const after=readdirSync(root).sort();
    for(const muxer of ['null','framemd5','framehash']){
      for(const command of [['-i','/in.flac','-f',muxer,'/flac.out'],['-i','/in.flac','-c:a','copy','-f',muxer,'/flac.out'],['-f','rawvideo','-s','40x30','-pix_fmt','gray','-r','25','-i','/in.gray','-f',muxer,'/video.out']]){
        // Declared rawvideo framemd5 is implemented (tests/differential/high-depth-formats.test.ts); framehash and null stay refused.
        if(muxer==='framemd5'&&command.includes('rawvideo'))continue;
        const result=await ffmpeg.exec(command);
        expect(result.exitCode,`${muxer} ${command.join(' ')}`).toBe(1);expect(result.diagnostics.at(-1)?.code).toBe('unsupported-command');expect(readdirSync(root).sort()).toEqual(after);checked++;
      }
    }
    expect(checked).toBe(22);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
