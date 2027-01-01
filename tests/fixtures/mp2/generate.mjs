// Regenerates the MPEG audio Layer I/II fixtures. Run from the repository
// root: node tests/fixtures/mp2/generate.mjs
//
// - Native-encoded Layer II: synthetic lavfi signals rendered and encoded by
//   the pinned reference ffmpeg with its mp2 and mp2fixed encoders (mono and
//   stereo at 32/44.1/48 kHz and the MPEG-2 LSF rates, one per allocation
//   table).
// - Constructed Layer I and joint/intensity/dual-channel Layer II: the pinned
//   reference has no Layer I encoder and its mp2 encoders only write stereo or
//   mono, so those frames are written here bit by bit from a seeded generator
//   (tonal mantissas, every allocation class, grouped quantization, all
//   scfsi codes, every joint-stereo bound, CRC words computed the way
//   handle_crc checks them, MPEG-2 and MPEG-2.5 rates).
// No third-party audio is involved.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

const ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/mp2'),work=mkdtempSync(join(tmpdir(),'edge-mp2-fixtures-'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const signals={
 tone:rate=>[`sine=frequency=440:sample_rate=${rate}:duration=0.6`,`anoisesrc=color=pink:sample_rate=${rate}:duration=0.6:amplitude=0.25:seed=7`],
 click:rate=>[`aevalsrc=exprs='if(lt(mod(t\\,0.09)\\,0.003)\\,0.9*sin(2*PI*2500*t)\\,0.02*sin(2*PI*180*t))':sample_rate=${rate}:duration=0.6`,`aevalsrc=exprs='if(lt(mod(t+0.03\\,0.11)\\,0.002)\\,-0.8\\,0.03*sin(2*PI*330*t))':sample_rate=${rate}:duration=0.6`]
};
function encode(name,encoder,kind,rate,channels,bitrate){
 const [a,b]=signals[kind](rate),file=join(out,name+'.mp2');
 const graph=channels===2?['-filter_complex','[0][1]amerge=inputs=2']:['-filter_complex','[0][1]amix=inputs=2:normalize=0'];
 execFileSync(ffmpeg,['-v','error','-y','-f','lavfi','-i',a,'-f','lavfi','-i',b,...graph,'-c:a',encoder,'-b:a',`${bitrate}k`,'-bitexact','-f','mp2',file]);
 return readFileSync(file);
}
// [name, encoder, signal, rate, channels, kb/s] — comments name the Layer II allocation table.
const encoded=[
 ['s48-stereo-192-mp2','mp2','tone',48000,2,192],        // table 0 (48 kHz, >= 56 kb/s per channel)
 ['s44-stereo-160-mp2','mp2','click',44100,2,160],       // table 0 (56..80 kb/s per channel)
 ['s32-mono-64-mp2fixed','mp2fixed','tone',32000,1,64],  // table 0
 ['s44-stereo-256-mp2fixed','mp2fixed','tone',44100,2,256], // table 1
 ['s44-mono-192-mp2','mp2','click',44100,1,192],         // table 1
 ['s44-mono-48-mp2fixed','mp2fixed','tone',44100,1,48],  // table 2
 ['s48-stereo-64-mp2','mp2','click',48000,2,64],         // table 2
 ['s32-mono-48-mp2','mp2','tone',32000,1,48],            // table 3
 ['s32-stereo-96-mp2fixed','mp2fixed','click',32000,2,96], // table 3
 ['s24-stereo-64-mp2','mp2','tone',24000,2,64],          // table 4 (LSF)
 ['s22-mono-32-mp2fixed','mp2fixed','click',22050,1,32], // table 4 (LSF, padding)
 ['s16-stereo-96-mp2','mp2','tone',16000,2,96]           // table 4 (LSF)
];

// ---- Constructed frames -------------------------------------------------
const bitrateTab=[[[0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384]],[[0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]]];
const rates=[44100,48000,32000];
const quantSteps=[3,5,7,9,15,31,63,127,255,511,1023,2047,4095,8191,16383,32767,65535];
const quantBits=[-5,-7,3,-10,4,5,6,7,8,9,10,11,12,13,14,15,16];
const rows=(n,bits,values)=>Array.from({length:n},()=>[bits,...values]).flat();
const table1=[...rows(3,4,[0,2,4,5,6,7,8,9,10,11,12,13,14,15,16]),...rows(8,4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,16]),...rows(12,3,[0,1,2,3,4,5,16]),...rows(7,2,[0,1,16])];
const table3=[...rows(2,4,[0,1,3,4,5,6,7,8,9,10,11,12,13,14,15]),...rows(10,3,[0,1,3,4,5,6,7])];
const table4=[...rows(4,4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14]),...rows(7,3,[0,1,3,4,5,6,7]),...rows(19,2,[0,1,3])];
const allocTables=[table1,table1,table3,table3,table4],sblimits=[27,30,8,12,30];
function selectTable(kbps,channels,freq,lsf){const ch=Math.trunc(kbps/channels);if(lsf)return 4;if((freq===48000&&ch>=56)||(ch>=56&&ch<=80))return 0;if(freq!==48000&&ch>=96)return 1;if(freq!==32000&&ch<=48)return 2;return 3;}
class Bits {
 constructor(){this.bits=[];}
 put(value,n){for(let i=n-1;i>=0;i--)this.bits.push(Math.floor(value/2**i)%2);}
 get length(){return this.bits.length;}
}
/** CRC-16 (0x8005, init 0xffff, MSB first) over bits: what handle_crc verifies. */
function crc16(bits){let crc=0xffff;for(const bit of bits){const top=(crc>>15)&1;crc=(crc<<1)&0xffff;if(top^bit)crc^=0x8005;}return crc;}
function constructed({layer,version,rateIndex,mode,channels,kbps,frames,modeExt,crc,padding,seed}){
 // version: 'mpeg1' | 'mpeg2' | 'mpeg25'
 const lsf=version==='mpeg1'?0:1,shift=version==='mpeg1'?0:version==='mpeg2'?1:2,rate=rates[rateIndex]>>shift;
 const bitrateIndex=bitrateTab[lsf][layer===1?0:1].indexOf(kbps);
 if(bitrateIndex<1)throw new Error(`bad bitrate ${kbps}`);
 let state=seed>>>0;const random=()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};
 const out=[];
 for(let f=0;f<frames;f++){
  const pad=padding==='alternate'?f&1:0,ext=typeof modeExt==='function'?modeExt(f):modeExt??0;
  const frameBytes=layer===1?(Math.trunc(kbps*12000/rate)+pad)*4:Math.trunc(kbps*144000/rate)+pad;
  const h=new Bits();
  h.put(0x7ff,11);h.put(version==='mpeg1'?3:version==='mpeg2'?2:0,2);h.put(4-layer,2);h.put(crc?0:1,1);
  h.put(bitrateIndex,4);h.put(rateIndex,2);h.put(pad,1);h.put(0,1);h.put(mode,2);h.put(ext,2);h.put(0,1);h.put(1,1);h.put(0,2);
  const body=new Bits(),budget=frameBytes*8-32-(crc?16:0);
  let protectedBits;
  const bound0=mode===1?(ext+1)*4:32;
  const phase=f*0.7;
  const tone=(i,j,ch,levels)=>{const v=Math.round((levels-1)/2*(1+0.85*Math.sin(phase+0.37*j*(i+1)+ch*1.3+0.11*i*i)));return Math.max(0,Math.min(levels-1,v));};
  if(layer===1){
   const alloc=[new Array(32).fill(0),new Array(32).fill(0)],sf=[new Array(32).fill(0),new Array(32).fill(0)];
   const active=8+Math.floor(random()*20);
   for(let i=0;i<32;i++)for(let ch=0;ch<2;ch++){alloc[ch][i]=i<active&&random()<0.9?1+Math.floor(random()*(i<4?14:i<12?9:5)):0;sf[ch][i]=6+Math.floor(random()*(i<4?18:36));}
   const bound=bound0;
   for(let i=bound;i<32;i++)alloc[1][i]=alloc[0][i];
   const cost=()=>{let bits=(bound*channels+(32-bound))*4;for(let i=0;i<32;i++){if(i<bound){for(let ch=0;ch<channels;ch++)if(alloc[ch][i])bits+=6+12*(alloc[ch][i]+1);}else if(alloc[0][i])bits+=12+12*(alloc[0][i]+1);}return bits;};
   for(let i=31;cost()>budget;i=(i+31)%32)for(let ch=0;ch<2;ch++)if(alloc[ch][i]>0)alloc[ch][i]--;
   for(let i=0;i<bound;i++)for(let ch=0;ch<channels;ch++)body.put(alloc[ch][i],4);
   for(let i=bound;i<32;i++)body.put(alloc[0][i],4);
   for(let i=0;i<bound;i++)for(let ch=0;ch<channels;ch++)if(alloc[ch][i])body.put(sf[ch][i],6);
   for(let i=bound;i<32;i++)if(alloc[0][i]){body.put(sf[0][i],6);body.put(sf[1][i],6);}
   for(let j=0;j<12;j++){
    for(let i=0;i<bound;i++)for(let ch=0;ch<channels;ch++){const n=alloc[ch][i];if(n)body.put(tone(i,j,ch,2**(n+1)-1),n+1);}
    for(let i=bound;i<32;i++){const n=alloc[0][i];if(n)body.put(tone(i,j,0,2**(n+1)-1),n+1);}
   }
   protectedBits=channels===1?8*16:8*32;
  }else{
   const table=selectTable(kbps,channels,rate,lsf),alloc=allocTables[table],sblimit=sblimits[table],bound=Math.min(bound0,sblimit);
   const offsets=[];for(let i=0,j=0;i<sblimit;i++){offsets.push(j);j+=1<<alloc[j];}
   const bitAlloc=[new Array(32).fill(0),new Array(32).fill(0)],scfsi=[new Array(32).fill(0),new Array(32).fill(0)],sf=[[],[]];
   for(let i=0;i<sblimit;i++){
    const nbal=alloc[offsets[i]],max=(1<<nbal)-1;
    for(let ch=0;ch<2;ch++){bitAlloc[ch][i]=random()<0.85?1+Math.floor(random()*max):0;scfsi[ch][i]=Math.floor(random()*4);sf[ch][i]=[0,1,2].map(()=>4+Math.floor(random()*(i<6?20:40)));}
   }
   for(let i=bound;i<sblimit;i++)bitAlloc[1][i]=bitAlloc[0][i];
   const quant=(i,b)=>quantBits[alloc[offsets[i]+b]];
   const granuleBits=(i,b)=>{const q=quant(i,b);return q<0?-q:3*q;};
   const sfCount=[3,2,1,2];
   const cost=()=>{
    let bits=0;
    for(let i=0;i<sblimit;i++)bits+=alloc[offsets[i]]*(i<bound?channels:1);
    for(let i=0;i<sblimit;i++)for(let ch=0;ch<channels;ch++)if(bitAlloc[ch][i])bits+=2+6*sfCount[scfsi[ch][i]];
    for(let i=0;i<sblimit;i++){if(i<bound){for(let ch=0;ch<channels;ch++)if(bitAlloc[ch][i])bits+=12*granuleBits(i,bitAlloc[ch][i]);}else if(bitAlloc[0][i])bits+=12*granuleBits(i,bitAlloc[0][i]);}
    return bits;
   };
   for(let i=sblimit-1;cost()>budget;i=(i+sblimit-1)%sblimit)for(let ch=0;ch<2;ch++)if(bitAlloc[ch][i]>0)bitAlloc[ch][i]--;
   for(let i=0;i<bound;i++)for(let ch=0;ch<channels;ch++)body.put(bitAlloc[ch][i],alloc[offsets[i]]);
   for(let i=bound;i<sblimit;i++)body.put(bitAlloc[0][i],alloc[offsets[i]]);
   for(let i=0;i<sblimit;i++)for(let ch=0;ch<channels;ch++)if(bitAlloc[ch][i])body.put(scfsi[ch][i],2);
   protectedBits=body.length;
   for(let i=0;i<sblimit;i++)for(let ch=0;ch<channels;ch++)if(bitAlloc[ch][i]){const s=sf[ch][i],code=scfsi[ch][i];if(code===0){body.put(s[0],6);body.put(s[1],6);body.put(s[2],6);}else if(code===2)body.put(s[0],6);else{body.put(s[0],6);body.put(s[2],6);}}
   for(let k=0;k<3;k++)for(let l=0;l<12;l+=3){
    const emit=(i,b,ch)=>{const q=alloc[offsets[i]+b],bits=quantBits[q];
     if(bits<0){const steps=quantSteps[q],v=[0,1,2].map(m=>tone(i,k*12+l+m,ch,steps));body.put(v[0]+steps*(v[1]+steps*v[2]),-bits);}
     else for(let m=0;m<3;m++)body.put(tone(i,k*12+l+m,ch,2**bits-1),bits);};
    for(let i=0;i<bound;i++)for(let ch=0;ch<channels;ch++)if(bitAlloc[ch][i])emit(i,bitAlloc[ch][i],ch);
    for(let i=bound;i<sblimit;i++)if(bitAlloc[0][i])emit(i,bitAlloc[0][i],0);
   }
  }
  if(body.length>budget)throw new Error('frame overflow');
  // Ancillary bits: a deterministic pattern instead of zeros.
  while(body.length<budget)body.put(body.length%3===0?1:0,1);
  const frame=new Bits();frame.bits.push(...h.bits);
  if(crc){const protectedData=[...h.bits.slice(16,32),...body.bits.slice(0,protectedBits)];frame.put(crc16(protectedData),16);}
  frame.bits.push(...body.bits);
  const bytes=new Uint8Array(frameBytes);for(let i=0;i<frame.bits.length;i++)if(frame.bits[i])bytes[i>>3]|=0x80>>(i&7);
  out.push(bytes);
 }
 return Buffer.concat(out);
}
// Layer I (.mp1) and constructed Layer II (.mp2) cases. mode: 0 stereo, 1 joint, 2 dual, 3 mono.
const built=[
 ['l1-s44-stereo-384','mp1',{layer:1,version:'mpeg1',rateIndex:0,mode:0,channels:2,kbps:384,frames:24,padding:'alternate',seed:11}],
 ['l1-s48-joint-256','mp1',{layer:1,version:'mpeg1',rateIndex:1,mode:1,channels:2,kbps:256,frames:24,modeExt:f=>f%4,seed:12}],
 ['l1-s32-mono-128-crc','mp1',{layer:1,version:'mpeg1',rateIndex:2,mode:3,channels:1,kbps:128,frames:20,crc:true,seed:13}],
 ['l1-s44-dual-320-crc','mp1',{layer:1,version:'mpeg1',rateIndex:0,mode:2,channels:2,kbps:320,frames:20,crc:true,padding:'alternate',seed:14}],
 ['l1-s22-joint-128','mp1',{layer:1,version:'mpeg2',rateIndex:0,mode:1,channels:2,kbps:128,frames:20,modeExt:f=>3-f%4,padding:'alternate',seed:15}],
 ['l1-s16-mono-64','mp1',{layer:1,version:'mpeg2',rateIndex:2,mode:3,channels:1,kbps:64,frames:16,seed:16}],
 ['l1-s11-stereo-96','mp1',{layer:1,version:'mpeg25',rateIndex:0,mode:0,channels:2,kbps:96,frames:12,seed:17}],
 ['l2-s44-joint-192','mp2',{layer:2,version:'mpeg1',rateIndex:0,mode:1,channels:2,kbps:192,frames:14,modeExt:f=>f%4,padding:'alternate',seed:21}],
 ['l2-s48-intensity-128','mp2',{layer:2,version:'mpeg1',rateIndex:1,mode:1,channels:2,kbps:128,frames:12,modeExt:0,seed:22}],
 ['l2-s32-joint-64-crc','mp2',{layer:2,version:'mpeg1',rateIndex:2,mode:1,channels:2,kbps:64,frames:10,modeExt:1,crc:true,seed:23}],
 ['l2-s44-dual-224','mp2',{layer:2,version:'mpeg1',rateIndex:0,mode:2,channels:2,kbps:224,frames:12,seed:24}],
 ['l2-s44-stereo-96-crc','mp2',{layer:2,version:'mpeg1',rateIndex:0,mode:0,channels:2,kbps:96,frames:12,crc:true,padding:'alternate',seed:25}],
 ['l2-s24-joint-96','mp2',{layer:2,version:'mpeg2',rateIndex:1,mode:1,channels:2,kbps:96,frames:12,modeExt:f=>(f+2)%4,seed:26}],
 ['l2-s22-intensity-64-crc','mp2',{layer:2,version:'mpeg2',rateIndex:0,mode:1,channels:2,kbps:64,frames:10,modeExt:0,crc:true,seed:27}],
 ['l2-s8-mono-32','mp2',{layer:2,version:'mpeg25',rateIndex:2,mode:3,channels:1,kbps:32,frames:8,seed:28}],
 ['l2-s12-joint-64','mp2',{layer:2,version:'mpeg25',rateIndex:1,mode:1,channels:2,kbps:64,frames:8,modeExt:f=>f%4,seed:29}]
];
const written={};
try{
 for(const name of readdirSync(out))if(/\.(mp1|mp2)$/.test(name))rmSync(join(out,name));
 for(const [name,encoder,kind,rate,channels,bitrate] of encoded)written[name+'.mp2']=encode(name,encoder,kind,rate,channels,bitrate);
 for(const [name,extension,options] of built){const bytes=constructed(options);writeFileSync(join(out,`${name}.${extension}`),bytes);written[`${name}.${extension}`]=bytes;}
}finally{rmSync(work,{recursive:true,force:true});}
// Native evidence for the unit suite: untrimmed float (NEON and -cpuflags 0)
// and fixed planes, the default (fixed decoder) WAV file and the stream copy
// framecrc file.
const nativeHashes=file=>{
 const path=join(out,file),run=args=>sha(execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28})),fixed=file.endsWith('.mp1')?'mp1':'mp2';
 const toFile=(args,extension)=>{const target=join(tmpdir(),`edge-mp2-${process.pid}-${file}.${extension}`);try{execFileSync(ffmpeg,['-v','error','-nostdin','-y',...args,target]);return sha(readFileSync(target));}finally{rmSync(target,{force:true});}};
 return {f32Default:run(['-c:a',fixed+'float','-i',path,'-f','f32le','-']),f32Scalar:run(['-cpuflags','0','-c:a',fixed+'float','-i',path,'-f','f32le','-']),s16Fixed:run(['-c:a',fixed,'-i',path,'-f','s16le','-']),
  wavDefault:toFile(['-i',path,'-bitexact'],'wav'),framecrcCopy:toFile(['-i',path,'-c','copy','-bitexact','-f','framecrc'],'crc')};
};
const manifest=Object.fromEntries(Object.entries(written).sort().map(([file,bytes])=>[file,{bytes:bytes.length,sha256:sha(bytes),native:nativeHashes(file)}]));
writeFileSync(join(out,'manifest.json'),JSON.stringify({reference:JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')).artifacts,files:manifest},null,1)+'\n');
console.log(Object.keys(manifest).length,'fixtures');
