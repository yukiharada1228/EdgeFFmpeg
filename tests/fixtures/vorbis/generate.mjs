// Regenerates the Vorbis decoder fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/vorbis/generate.mjs
// n-*: synthetic lavfi signals encoded by the pinned reference ffmpeg's native vorbis encoder (-strict -2), which
//      writes stereo with 2048-sample blocks only, into Ogg, Matroska and WebM.
// w-*: streams from the test writer in encoder.mjs (mono, 5.1, 7.1, block sizes 64 .. 8192, residue types 0/1/2,
//      submaps, coupling, codebook forms), muxed into Ogg here and remuxed by the reference (-c copy) into Matroska.
// r-*: streams the decoder refuses or rejects (floor type 0, lookup type 2, a corrupt codebook sync, no setup header,
//      a decode error rate above -max_error_rate).
// e-*: a stream with one rejected audio packet, which the reference drops and keeps decoding.
// All signals are generated here, so the fixtures carry no third-party audio.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {codebook,completeLengths,encodeStream,oggStream} from './encoder.mjs';
const ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/vorbis'),sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const native=args=>execFileSync(ffmpeg,['-v','error','-nostdin','-y',...args],{maxBuffer:1<<28});
for(const file of readdirSync(out))if(/\.(ogg|oga|mkv|mka|webm)$/.test(file))rmSync(join(out,file));

// ff_vorbis_floor1_inverse_db_table, read from the pinned source for the writer's floor envelope.
const table=(()=>{const src=readFileSync('upstream/ffmpeg/libavcodec/vorbis_data.c','utf8'),at=src.indexOf('ff_vorbis_floor1_inverse_db_table[256]');return src.slice(src.indexOf('{',at)+1,src.indexOf('}',at)).split(',').map(v=>v.trim()).filter(Boolean).map(v=>Math.fround(Number(v.replace(/F$/i,''))));})();
if(table.length!==256)throw new Error('inverse dB table');

let seed=0x2545f491;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
/** Per-channel test signals: tones, a sweep, noise and clicks (the clicks give sharp spectral envelopes). */
function signal(kind,channel,rate,seconds){
 const n=Math.round(rate*seconds),f=[440,660,550,330,880,220,770,990][channel%8],out=new Float64Array(n);
 for(let i=0;i<n;i++){const t=i/rate;
  out[i]=kind==='tone'?0.35*Math.sin(2*Math.PI*f*t)+0.15*Math.sin(2*Math.PI*(f/2+400*t)*t)+0.04*(random()-0.5)
   :kind==='noise'?0.4*(random()-0.5)+0.1*Math.sin(2*Math.PI*f*t)
   :kind==='click'?(t%0.13<0.004?0.9*Math.sin(2*Math.PI*(2500+300*channel)*t):0.03*Math.sin(2*Math.PI*f/2*t))
   :kind==='lfe'?(channel===5?0.5*Math.sin(2*Math.PI*45*t):0.3*Math.sin(2*Math.PI*f*t)+0.02*(random()-0.5)):0;}
 return out;
}

// ---- codebooks ----
const floorBook=codebook({dimensions:1,lengths:new Array(256).fill(8)});
const floorBook512=codebook({dimensions:1,lengths:new Array(512).fill(9),form:'ordered'});
const unaryBook=codebook({dimensions:1,lengths:[...Array.from({length:26},(_,i)=>i+1),26],form:'ordered'});
const singleBook=codebook({dimensions:1,lengths:[1]});
const smallBook=codebook({dimensions:1,lengths:completeLengths(16),form:'sparse'});
const masterBook=codebook({dimensions:1,lengths:new Array(16).fill(4)});
const fineBook=codebook({dimensions:2,lengths:completeLengths(225),lookup:1,minimum:-7,delta:1,values:15});
const quadBook=codebook({dimensions:4,lengths:completeLengths(81),lookup:1,minimum:-1,delta:1,values:3});
const coarseBook=codebook({dimensions:2,lengths:completeLengths(49),lookup:1,minimum:-24,delta:8,values:7,form:'ordered'});
const seqBook=codebook({dimensions:2,lengths:completeLengths(25),lookup:1,minimum:-2,delta:1,values:5,sequence:true});
// A sparse lookup type 1 book: only the odd entries (values -7, -5, ..., 7) are used, so symbols are compacted.
const oddBook=codebook({dimensions:1,lengths:Array.from({length:16},(_,i)=>i%2?3:0),lookup:1,minimum:-8,delta:1,values:16,form:'sparse'});
const classBook3=codebook({dimensions:2,lengths:completeLengths(9),form:'ordered'});
const classBook4=codebook({dimensions:1,lengths:completeLengths(4)});
const classBook5=codebook({dimensions:2,lengths:completeLengths(25)});
const lookupZeroBook=codebook({dimensions:2,lengths:completeLengths(8)});
// Lookup type 2 (explicit vectors), which the reference decoder rejects ("Codebook lookup type not supported").
const lookupTwoBook={...codebook({dimensions:1,lengths:completeLengths(4)}),lookup:2,minimum:0,delta:1,values:4};
const allBooks=[lookupTwoBook,floorBook,floorBook512,unaryBook,singleBook,smallBook,masterBook,fineBook,quadBook,coarseBook,seqBook,oddBook,classBook3,classBook4,classBook5,lookupZeroBook];

// ---- residue classes ----
const clamp=(v,l)=>Math.max(-l,Math.min(l,v));
const fine={books:[fineBook],fits:part=>part.every(v=>Math.abs(v)<=7),take:(pass,w)=>w};
const quad={books:[quadBook],fits:part=>part.every(v=>Math.abs(v)<=1),take:(pass,w)=>w};
const cascade={books:[coarseBook,fineBook],fits:part=>part.every(v=>Math.abs(v)<=31),take:(pass,w)=>pass===0?w.map(v=>clamp(Math.round(v/8)*8,24)):w};
const seq={books:[seqBook],fits:part=>{for(let i=0;i<part.length;i+=2)if(Math.abs(part[i])>2||Math.abs(part[i+1]-part[i])>2)return false;return true;},take:(pass,w)=>w};
const odd={books:[null,oddBook],fits:part=>part.every(v=>Math.abs(v)<=7&&v%2!==0),take:(pass,w)=>w};
// The lookup type 0 pass-0 book carries no vectors: the decoder reads nothing for it.
const skipped={books:[lookupZeroBook,fineBook],fits:fine.fits,take:(pass,w)=>w};
const silence={books:[],fits:part=>part.every(v=>v===0),take:(pass,w)=>w};
function residue(type,{begin=0,end,partitionSize=16,classes,classbook,gain=1,limit=classes.includes(cascade)?31:classes.some(cls=>cls===fine||cls===skipped)?7:1,quantize=v=>v}){
 return {type,begin,end,partitionSize,classes,classbook,gain,limit,quantize,maxpass:Math.max(0,...classes.map(cls=>cls.books.length-1))};
}

// ---- floors ----
function floor1({rangebits,multiplier,partitionClasses,classes,xs}){
 const list=[{x:0},{x:1<<rangebits},...xs.map(x=>({x}))].map(entry=>({...entry,low:0,high:1,sort:0}));
 for(let i=2;i<list.length;i++)for(let j=2;j<i;j++){const t=list[j].x;if(t<list[i].x){if(t>list[list[i].low].x)list[i].low=j;}else if(t<list[list[i].high].x)list[i].high=j;}
 const order=list.map((_,i)=>i).sort((a,b)=>list[a].x-list[b].x);
 const expected=2+partitionClasses.reduce((s,c)=>s+classes[c].dim,0);
 if(expected!==list.length)throw new Error(`floor has ${list.length} posts, classes need ${expected}`);
 return {type:1,rangebits,multiplier,partitionClasses,classes,list,order};
}
/** Distinct posts spread log-like over (0, 2^rangebits). */
const posts=(rangebits,count)=>{const max=1<<rangebits,out=new Set();for(let i=1;out.size<count;i++){const x=Math.min(max-1,Math.max(1,Math.round(max*((i/(count+1))**1.7))));if(!out.has(x))out.add(x);else out.add(Math.min(max-1,x+i));}return [...out];};
const plainClass=(dim,book)=>({dim,subclasses:0,books:[book]});
function floorFor(rangebits,multiplier,{sub=true,long=false}={}){
 const book=multiplier===1?floorBook512:floorBook;
 const classes=[plainClass(3,book),sub?{dim:2,subclasses:2,masterbook:masterBook,books:[null,long?unaryBook:smallBook,book,singleBook]}:plainClass(2,book)];
 const partitionClasses=rangebits<=5?[0,1]:rangebits<=7?[0,1,0,1]:[0,1,0,1,1,0,1];
 const count=partitionClasses.reduce((s,c)=>s+classes[c].dim,0);
 return floor1({rangebits,multiplier,partitionClasses,classes,xs:posts(rangebits,count)});
}

// ---- stream configurations ----
function stream(name,{rate,channels,bl0,bl1,kind,seconds,floors,residues,mappings,modes,pattern,silent,overrun,tags,extraBooks=[]}){
 const signals=Array.from({length:channels},(_,c)=>signal(kind,c,rate,seconds));
 const used=new Set(extraBooks);
 for(const floor of floors)for(const cls of floor.classes??[]){for(const book of cls.books)if(book)used.add(book);if(cls.masterbook)used.add(cls.masterbook);}
 for(const res of residues){used.add(res.classbook);for(const cls of res.classes)for(const book of cls.books)if(book)used.add(book);}
 const codebooks=allBooks.filter(book=>used.has(book));
 if(!codebooks.length)codebooks.push(floorBook);
 return {name,...encodeStream({rate,channels,bl0,bl1,codebooks,floors,residues,mappings,modes,pattern,silent,overrun,tags,nominal:96000,signal:signals},table)};
}
/** A repeating block pattern of `count` packets from a string of S (short) and L (long) letters. */
const blocks=(letters,count)=>Array.from({length:count},(_,i)=>letters[i%letters.length]==='S'?0:1);
const twoModes=(short,long)=>[{blockflag:0,mapping:short},{blockflag:1,mapping:long}];
const mapping=(submaps,coupling=[],mux=null)=>({submaps,coupling,mux});

const streams=[];
{ // Mono 22.05 kHz, 256/2048 blocks, residue type 1, separate short and long floors.
 const fs=floorFor(7,2),fl=floorFor(10,2,{long:true});
 const rs=residue(1,{end:128,classes:[silence,quad,fine,cascade],classbook:classBook4}),rl=residue(1,{end:1024,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-mono22-short',{rate:22050,channels:1,bl0:8,bl1:11,kind:'click',seconds:0.9,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LLSSSSSSSSLLSL',14)}),{}]);
}
{ // Mono 44.1 kHz, 64/8192 blocks (the extreme sizes), residue type 0, floor multiplier 1.
 const fs=floorFor(5,1,{sub:false}),fl=floorFor(12,1,{long:true});
 const rs=residue(0,{end:32,partitionSize:8,classes:[silence,fine,quad],classbook:classBook3}),rl=residue(0,{end:4096,partitionSize:32,classes:[silence,quad,fine,seq],classbook:classBook4});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-mono44-extreme',{rate:44100,channels:1,bl0:6,bl1:13,kind:'tone',seconds:0.8,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:[1,0,0,0,0,1,1,0,1,1]}),{}]);
}
{ // Stereo 48 kHz coupled, 128/1024 blocks, residue type 2 with a two-pass cascade and sequence_p, silent channels.
 const fs=floorFor(6,2),fl=floorFor(9,3);
 const rs=residue(2,{end:128,classes:[silence,seq,fine,cascade,skipped],classbook:classBook5}),rl=residue(2,{end:1024,classes:[silence,quad,seq,fine,cascade],classbook:classBook5});
 const ms=mapping([{floor:fs,residue:rs}],[[0,1]]),ml=mapping([{floor:fl,residue:rl}],[[0,1]]);
 streams.push([stream('w-stereo48-coupled',{rate:48000,channels:2,bl0:7,bl1:10,kind:'tone',seconds:0.6,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LLLSSLSSSSLLL',26),silent:(c,i)=>i%7===3&&c===1||i===11,tags:['TITLE=Writer stereo','ARTIST=EdgeFFmpeg']}),{}]);
}
{ // Stereo 44.1 kHz uncoupled, 512/4096 blocks, residue type 1 per channel, floor multiplier 3, odd-only sparse class.
 const fs=floorFor(8,3),fl=floorFor(11,4);
 const odd1=v=>v===0?0:v%2?v:v+Math.sign(v);
 const rs=residue(1,{end:256,classes:[silence,odd,fine],classbook:classBook3,quantize:odd1,limit:7}),rl=residue(1,{end:2048,classes:[silence,odd,quad,fine,cascade],classbook:classBook5});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-stereo44-split',{rate:44100,channels:2,bl0:9,bl1:12,kind:'noise',seconds:0.7,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LSSLLSLSSSLL',12)}),{}]);
}
{ // 5.1 at 48 kHz: two submaps (FL FR RL RR with residue type 2, FC and LFE with residue type 1), two coupling steps.
 const f0s=floorFor(7,2),f1s=floorFor(7,4,{sub:false}),f0l=floorFor(10,2,{long:true}),f1l=floorFor(10,4);
 const r0s=residue(2,{end:512,classes:[silence,quad,fine,cascade],classbook:classBook4}),r1s=residue(1,{end:128,classes:[silence,fine],classbook:classBook3});
 const r0l=residue(2,{end:4096,partitionSize:32,classes:[silence,quad,fine,cascade],classbook:classBook4}),r1l=residue(1,{end:1024,classes:[silence,quad,fine],classbook:classBook3});
 // Vorbis order FL FC FR RL RR LFE.
 const mux=[0,1,0,0,0,1],coupling=[[0,2],[3,4]];
 const ms=mapping([{floor:f0s,residue:r0s},{floor:f1s,residue:r1s}],coupling,mux),ml=mapping([{floor:f0l,residue:r0l},{floor:f1l,residue:r1l}],coupling,mux);
 streams.push([stream('w-51-48-submaps',{rate:48000,channels:6,bl0:8,bl1:11,kind:'lfe',seconds:0.5,floors:[f0s,f1s,f0l,f1l],residues:[r0s,r1s,r0l,r1l],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LLSSLLLSL',12),silent:(c,i)=>c===5&&i%3===1||c===3&&i===4}),{matroska:true}]);
}
{ // 5.1 at 44.1 kHz: one submap, residue type 2 without coupling, floor multiplier 4, the 26-bit codebook.
 const fs=floorFor(7,4,{long:true}),fl=floorFor(10,4,{long:true});
 const rs=residue(2,{end:768,classes:[silence,quad,fine],classbook:classBook3}),rl=residue(2,{end:6144,partitionSize:32,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-51-44-plain',{rate:44100,channels:6,bl0:8,bl1:11,kind:'click',seconds:0.5,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LSSL',12),silent:(c,i)=>(c+i)%5===0}),{}]);
}
{ // 7.1 at 48 kHz and quad at 16 kHz: the channel layout offsets, residue type 2, one long mode only.
 const fl=floorFor(10,2);
 const rl=residue(2,{end:8192,partitionSize:32,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-71-48',{rate:48000,channels:8,bl0:8,bl1:11,kind:'lfe',seconds:0.3,floors:[fl],residues:[rl],mappings:[ml],modes:[{blockflag:1,mapping:ml}],pattern:new Array(8).fill(0)}),{}]);
 const fq=floorFor(9,2),rq=residue(2,{end:2048,partitionSize:32,classes:[silence,quad,fine,cascade],classbook:classBook4}),mq=mapping([{floor:fq,residue:rq}]);
 streams.push([stream('w-quad16',{rate:16000,channels:4,bl0:8,bl1:10,kind:'tone',seconds:0.5,floors:[fq],residues:[rq],mappings:[mq],modes:[{blockflag:1,mapping:mq},{blockflag:1,mapping:mq}],pattern:blocks('L',9)}),{}]);
}
{ // The libvorbis quirk: a short-block residue ending one partition past the block (ptns_to_read - 1, one extra classword).
 const fs=floorFor(7,2),fl=floorFor(10,2);
 const rs=residue(1,{end:144,classes:[silence,quad,fine],classbook:classBook3}),rl=residue(1,{end:1024,classes:[silence,quad,fine],classbook:classBook3});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('w-mono44-bug',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.4,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LSSSL',10)}),{}]);
}
{ // Truncated residues: some packets end mid-residue, which the decoder treats as an overread and keeps.
 const fl=floorFor(10,2);
 const rl=residue(2,{end:2048,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ml=mapping([{floor:fl,residue:rl}],[[0,1]]);
 streams.push([stream('w-stereo22-overread',{rate:22050,channels:2,bl0:8,bl1:11,kind:'noise',seconds:0.5,floors:[fl],residues:[rl],mappings:[ml],modes:[{blockflag:1,mapping:ml}],pattern:new Array(10).fill(0),overrun:i=>i%3===2?400+i*37:0}),{}]);
}
{ // A stream starting at granule 4096 with a trimmed last page (start time and end trimming through the Ogg demuxer).
 const fs=floorFor(7,2),fl=floorFor(10,2);
 const rs=residue(1,{end:128,classes:[silence,quad,fine],classbook:classBook3}),rl=residue(1,{end:1024,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 const s=stream('w-mono48-offset',{rate:48000,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.5,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes:twoModes(ms,ml),pattern:blocks('LLSSLLL',14)});
 const total=s.durations.reduce((a,b)=>a+b,0);
 streams.push([s,{granuleOffset:4096n,finalGranule:4096n+BigInt(total-700)}]);
}
// Refused and rejected setups.
{
 const fl=floorFor(10,2),rl=residue(1,{end:1024,classes:[silence,fine],classbook:classBook3}),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('r-floor0',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.2,floors:[fl,{type:0}],residues:[rl],mappings:[ml],modes:[{blockflag:1,mapping:ml}],pattern:new Array(8).fill(0)}),{perPage:2}]);
}
{
 const fl=floorFor(10,2),rl=residue(1,{end:1024,classes:[silence,fine],classbook:classBook3}),ml=mapping([{floor:fl,residue:rl}]);
 const s=stream('r-lookup2',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.2,floors:[fl],residues:[rl],mappings:[ml],modes:[{blockflag:1,mapping:ml}],pattern:new Array(8).fill(0),extraBooks:[lookupTwoBook]});
 streams.push([s,{perPage:2}]);
}
{ // No setup header: the identification and comment headers are followed by audio packets.
 const fl=floorFor(10,2),rl=residue(1,{end:1024,classes:[silence,fine],classbook:classBook3}),ml=mapping([{floor:fl,residue:rl}]);
 streams.push([stream('r-nosetup',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.2,floors:[fl],residues:[rl],mappings:[ml],modes:[{blockflag:1,mapping:ml}],pattern:new Array(4).fill(0)}),{omitSetup:true}]);
}
{ // Three modes (two mode bits) so that mode 3 is out of range: one rejected packet (e-) and mostly rejected packets (r-).
 const fs=floorFor(7,2),fl=floorFor(10,2);
 const rs=residue(1,{end:128,classes:[silence,quad,fine],classbook:classBook3}),rl=residue(1,{end:1024,classes:[silence,quad,fine,cascade],classbook:classBook4});
 const ms=mapping([{floor:fs,residue:rs}]),ml=mapping([{floor:fl,residue:rl}]);
 const modes=[{blockflag:0,mapping:ms},{blockflag:1,mapping:ml},{blockflag:1,mapping:ml}];
 streams.push([stream('e-badpacket',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.5,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes,pattern:[1,2,1,0,0,1,-1,2,1,1,0,1,1]}),{perPage:3}]);
 streams.push([stream('r-errors',{rate:44100,channels:1,bl0:8,bl1:11,kind:'tone',seconds:0.5,floors:[fs,fl],residues:[rs,rl],mappings:[ms,ml],modes,pattern:[1,-1,-1,1,-1,-1,2,-1,-1,1,-1,-1]}),{perPage:3}]);
}
const files={};
const record=(name,extra={})=>{const bytes=readFileSync(join(out,name));files[name]={bytes:bytes.length,sha256:sha(bytes),...extra};};
for(const [s,options] of streams){
 const bytes=oggStream(s,{perPage:5,...options});
 writeFileSync(join(out,`${s.name}.ogg`),bytes);
 if(options.matroska){native(['-i',join(out,`${s.name}.ogg`),'-c','copy','-fflags','+bitexact','-f','matroska',join(out,`${s.name}.mkv`)]);}
}
// A lookup type 2 codebook and a corrupt codebook sync: patch the setup header of a written stream.
{
 const base=readFileSync(join(out,'w-mono22-short.ogg'));
 const setupAt=base.indexOf(Buffer.from('\x05vorbis','latin1'));
 // The first codebook follows the signature and the 8-bit codebook count: sync 0x564342 (24 bits, LSB first).
 const sync=Buffer.from(base);sync[setupAt+8]^=0x01;
 writeFileSync(join(out,'r-badsync.ogg'),rewriteCrc(sync));
}
function rewriteCrc(bytes){
 const CRC=new Uint32Array(256);for(let i=0;i<256;i++){let c=i<<24;for(let j=0;j<8;j++)c=c&0x80000000?(c<<1)^0x04c11db7:c<<1;CRC[i]=c>>>0;}
 for(let at=0;at<bytes.length;){
  if(bytes.toString('latin1',at,at+4)!=='OggS')throw new Error('page sync');
  const segments=bytes[at+26],body=[...bytes.subarray(at+27,at+27+segments)].reduce((a,b)=>a+b,0),size=27+segments+body;
  bytes.writeUInt32LE(0,at+22);let v=0;for(let i=at;i<at+size;i++)v=((v<<8)^CRC[((v>>>24)^bytes[i])&255])>>>0;bytes.writeUInt32LE(v,at+22);at+=size;
 }
 return bytes;
}
// Native-encoded stereo streams.
const lavfi=(kind,rate,seconds)=>`aevalsrc=${[0,1].map(c=>kind==='tone'?`0.35*sin(2*PI*${[440,660][c]}*t)+0.15*sin(2*PI*(${[220,330][c]}+400*t)*t)+0.04*(random(${c})-0.5)`:kind==='noise'?`0.4*(random(${c})-0.5)+0.1*sin(2*PI*${[440,660][c]}*t)`:`if(lt(mod(t+${c*0.013}\\,0.21)\\,0.004)\\,0.9*sin(2*PI*${2500+c*300}*t)\\,0.03*sin(2*PI*${[220,330][c]}*t))`).join('|')}:s=${rate}:d=${seconds}`;
const nativeCases=[
 ['n-s44-q3.ogg','tone',44100,0.8,[],'ogg'],['n-s48-q8.ogg','noise',48000,0.6,['-q:a','8'],'ogg'],['n-s22-q1.ogg','click',22050,1.0,['-q:a','1'],'ogg'],
 ['n-s16-q5.ogg','tone',16000,0.7,['-q:a','5'],'ogg'],['n-s96-b128.ogg','click',96000,0.4,['-b:a','128k'],'ogg'],
 ['n-s44-mkv.mkv','click',44100,0.8,[],'matroska'],['n-s48-mka.mka','tone',48000,0.6,['-q:a','6'],'matroska'],['n-s22-webm.webm','noise',22050,0.7,[],'webm'],
];
for(const [name,kind,rate,seconds,options,format] of nativeCases)native(['-f','lavfi','-i',lavfi(kind,rate,seconds),'-c:a','vorbis','-strict','-2',...options,'-fflags','+bitexact','-f',format,join(out,name)]);
for(const name of readdirSync(out).filter(file=>/\.(ogg|mkv|mka|webm)$/.test(file)).sort()){
 // The identification header gives the channel count and rate (ffprobe itself fails on the rejected setups).
 const bytes=readFileSync(join(out,name)),id=bytes.indexOf(Buffer.from('\x01vorbis','latin1'));
 const channels=bytes[id+11],sampleRate=bytes.readUInt32LE(id+12);
 let nativeF32le=null;
 if(!name.startsWith('r-'))nativeF32le=sha(native(['-i',join(out,name),'-f','f32le','-']));
 record(name,{channels,sampleRate,nativeF32le});
}
writeFileSync(join(out,'manifest.json'),JSON.stringify({generator:'tests/fixtures/vorbis/generate.mjs',files},null,1)+'\n');
console.log(Object.entries(files).map(([name,entry])=>`${name} ${entry.bytes}`).join('\n'));
