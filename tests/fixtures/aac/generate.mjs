// Regenerates the AAC-LC fixtures: synthetic lavfi signals encoded by the pinned reference ffmpeg's native aac
// encoder into MP4 (m4a), Matroska, MPEG-TS and raw ADTS, then records their hashes and the Native decoded-output
// hashes in manifest.json. Run from the repository root: node tests/fixtures/aac/generate.mjs
// The signals are generated here, so the fixtures carry no third-party audio.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/aac'),sha=bytes=>createHash('sha256').update(bytes).digest('hex');
/** Per-channel expressions: tones with a slow sweep, pink-ish noise and, for "click", periodic bursts (short windows). */
const expression=(kind,channel)=>{
 const f=[440,660,550,330,880,220,770,990][channel];
 if(kind==='tone')return `0.35*sin(2*PI*${f}*t)+0.2*sin(2*PI*(${f/2}+${300+channel*50}*t)*t)+0.05*(random(${channel})-0.5)`;
 if(kind==='click')return `if(lt(mod(t+${channel*0.013}\\,0.21)\\,0.004)\\,0.9*sin(2*PI*${2500+channel*300}*t)\\,0.03*sin(2*PI*${f/2}*t))`;
 if(kind==='noise')return `0.4*(random(${channel})-0.5)+0.1*sin(2*PI*${f}*t)`;
 if(kind==='wide')return `0.5*sin(2*PI*1000*t+${channel*0.2})+0.08*(random(${channel})-0.5)`;
 if(kind==='lfe')return channel===3?`0.5*sin(2*PI*45*t)`:`0.3*sin(2*PI*${f}*t)+0.03*(random(${channel})-0.5)`;
 throw new Error(kind);
};
const layouts={1:'mono',2:'stereo',3:'3.0',4:'4.0',5:'5.0(side)',6:'5.1',8:'7.1'};
/** name, signal, rate, channel count, duration, encoder options, container ('m4a' | 'mkv' | 'ts' | 'aac'). */
const cases=[
 ['s44-mono-128','tone',44100,1,0.8,['-b:a','128k'],'m4a'],
 ['s48-stereo-128','tone',48000,2,0.8,['-b:a','128k'],'m4a'],
 ['s44-stereo-click-96','click',44100,2,1.0,['-b:a','96k'],'m4a'],
 ['s48-mono-click-64','click',48000,1,1.0,['-b:a','64k'],'m4a'],
 ['s22-stereo-pns-24','noise',22050,2,1.0,['-b:a','24k','-aac_pns','1'],'m4a'],
 ['s22-mono-pns-16','noise',22050,1,1.0,['-b:a','16k','-aac_pns','1'],'m4a'],
 ['s44-stereo-is-32','wide',44100,2,1.0,['-b:a','32k','-aac_is','1','-aac_ms','1'],'m4a'],
 ['s44-stereo-is-fast-40','wide',44100,2,1.0,['-b:a','40k','-aac_coder','fast','-aac_is','1'],'m4a'],
 ['s44-stereo-ms-off-64','tone',44100,2,0.8,['-b:a','64k','-aac_ms','0','-aac_is','0','-aac_pns','0','-aac_tns','0'],'m4a'],
 ['s32-stereo-fast-64','click',32000,2,1.0,['-b:a','64k','-aac_coder','fast'],'m4a'],
 ['s8-mono-16','tone',8000,1,1.0,['-b:a','16k'],'m4a'],
 ['s11-stereo-24','click',11025,2,1.0,['-b:a','24k'],'m4a'],
 ['s12-mono-24','noise',12000,1,1.0,['-b:a','24k'],'m4a'],
 ['s16-stereo-32','tone',16000,2,1.0,['-b:a','32k'],'m4a'],
 ['s24-mono-32','click',24000,1,1.0,['-b:a','32k'],'m4a'],
 ['s64-stereo-160','tone',64000,2,0.5,['-b:a','160k'],'m4a'],
 ['s96-mono-128','click',96000,1,0.5,['-b:a','128k'],'m4a'],
 ['s48-3ch-160','tone',48000,3,0.6,['-b:a','160k'],'m4a'],
 ['s48-4ch-192','click',48000,4,0.6,['-b:a','192k'],'m4a'],
 ['s48-5ch-side-224','tone',48000,5,0.6,['-b:a','224k'],'m4a'],
 ['s48-51-256','lfe',48000,6,0.8,['-b:a','256k'],'m4a'],
 ['s44-51-click-192','click',44100,6,0.6,['-b:a','192k'],'m4a'],
 ['s48-71-320','lfe',48000,8,0.5,['-b:a','320k'],'m4a'],
 ['s44-stereo-pce-96','tone',44100,2,0.6,['-b:a','96k','-aac_pce','1'],'m4a'],
 ['s48-51-pce-256','lfe',48000,6,0.5,['-b:a','256k','-aac_pce','1'],'m4a'],
 ['s44-stereo-128-adts','click',44100,2,0.8,['-b:a','128k'],'aac'],
 ['s22-mono-pns-adts','noise',22050,1,0.8,['-b:a','20k','-aac_pns','1'],'aac'],
 ['s48-51-adts','lfe',48000,6,0.5,['-b:a','256k'],'aac'],
 ['s48-stereo-96-mkv','tone',48000,2,0.8,['-b:a','96k'],'mkv'],
 ['s44-mono-click-mkv','click',44100,1,0.8,['-b:a','64k'],'mkv'],
 ['s48-stereo-128-ts','click',48000,2,0.8,['-b:a','128k'],'ts'],
];
const format={m4a:['-f','mp4'],mkv:['-f','matroska'],ts:['-f','mpegts'],aac:['-f','adts']};
for(const file of readdirSync(out))if(/\.(m4a|mp4|mkv|m2t|aac)$/.test(file))rmSync(join(out,file));
const files={};
for(const [name,kind,rate,channels,duration,options,container] of cases){
 const exprs=[...Array(channels)].map((_,c)=>expression(kind,c)).join('|');
 const extension=container==='ts'?'m2t':container,file=join(out,`${name}.${extension}`);
 execFileSync(ffmpeg,['-v','error','-y','-f','lavfi','-i',`aevalsrc=exprs='${exprs}':sample_rate=${rate}:duration=${duration}:channel_layout=${layouts[channels]}`,'-c:a','aac',...options,'-bitexact','-fflags','+bitexact','-flags','+bitexact',...format[container],file]);
 const bytes=readFileSync(file);
 const decoded=execFileSync(ffmpeg,['-v','error','-i',file,'-f','f32le','-'],{maxBuffer:1<<28});
 files[`${name}.${extension}`]={bytes:bytes.length,sha256:sha(bytes),signal:kind,sampleRate:rate,channels,encoder:options,nativeF32le:sha(decoded),nativeF32leBytes:decoded.length};
}
// An MP4 with an mpeg4 video track next to the AAC track (Native selects only the audio for PCM outputs).
{
 const file=join(out,'s44-stereo-with-video.mp4');
 execFileSync(ffmpeg,['-v','error','-y','-f','lavfi','-i','testsrc=size=32x32:rate=10:duration=0.5','-f','lavfi','-i',`aevalsrc=exprs='${expression('tone',0)}|${expression('tone',1)}':sample_rate=44100:duration=0.5:channel_layout=stereo`,'-c:v','mpeg4','-c:a','aac','-b:a','96k','-bitexact','-fflags','+bitexact','-flags','+bitexact','-f','mp4',file]);
 const bytes=readFileSync(file),decoded=execFileSync(ffmpeg,['-v','error','-i',file,'-vn','-f','f32le','-'],{maxBuffer:1<<28});
 files['s44-stereo-with-video.mp4']={bytes:bytes.length,sha256:sha(bytes),signal:'tone',sampleRate:44100,channels:2,encoder:['-b:a','96k'],video:'mpeg4',nativeF32le:sha(decoded),nativeF32leBytes:decoded.length};
}
// AudioSpecificConfig edits of encoded files (same length, so no box sizes change): channel configuration 7 for the
// 7.1 element sequence (SCE CPE CPE CPE LFE, which the encoder signals as configuration 12), and an explicit SBR sync
// extension (88.2 kHz extension rate) on an AAC-LC stream, which Native decodes as HE-AAC and this port refuses.
const bits=text=>Buffer.from(text.match(/.{8}/g).map(byte=>parseInt(byte,2)));
const patches=[
 ['s48-71-config7.m4a','s48-71-320.m4a',Buffer.from([0x11,0xe0,0x56,0xe5,0x00]),Buffer.from([0x11,0xb8,0x56,0xe5,0x00])],
 ['s44-stereo-sbr-signalled.m4a','s44-stereo-click-96.m4a',Buffer.from([0x12,0x10,0x56,0xe5,0x00]),bits('0001001000010000'+'01010110111'+'00101'+'1'+'0001'+'000')],
];
for(const [name,base,from,to] of patches){
 const bytes=Buffer.from(readFileSync(join(out,base))),at=bytes.indexOf(from);
 if(at<0||bytes.indexOf(from,at+1)>=0)throw new Error('AudioSpecificConfig not found exactly once in '+base);
 to.copy(bytes,at);writeFileSync(join(out,name),bytes);
 const decoded=execFileSync(ffmpeg,['-v','error','-i',join(out,name),'-f','f32le','-'],{maxBuffer:1<<28});
 files[name]={bytes:bytes.length,sha256:sha(bytes),patchedFrom:base,sampleRate:files[base].sampleRate,channels:files[base].channels,nativeF32le:sha(decoded),nativeF32leBytes:decoded.length};
}
const version=execFileSync(ffmpeg,['-version'],{encoding:'utf8'}).split('\n')[0];
writeFileSync(join(out,'manifest.json'),JSON.stringify({reference:{ffmpeg:sha(readFileSync(ffmpeg)),version},files},null,1)+'\n');
