// Regenerates the Opus decoder fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/opus/generate.mjs [path/to/opus_newvectors]
// n-*: synthetic lavfi signals encoded by the pinned reference ffmpeg's native opus encoder (-strict -2), which writes
//      CELT-only mono or stereo, as Ogg Opus, remuxed by the reference (-c copy) to WebM and Matroska.
// v-*: packet runs cut from the RFC 6716 / RFC 8251 decoder test vectors (opus_testvectors-rfc8251.tar.gz from
//      https://opus-codec.org/testvectors/, verified by the SHA-256 digests below) and wrapped into Ogg Opus by
//      ogg-writer.mjs: SILK narrow/medium/wide band, hybrid super-wide/full band, CELT in every configuration, the
//      SILK/CELT/hybrid transitions with redundancy frames and multi-frame (code 1-3) packets; some are remuxed by the
//      reference to WebM and Matroska.
// m-*: multistream packets (channel mapping family 1) assembled from those runs: 5.1 with SILK, CELT and hybrid
//      streams, and a quad layout with a silent and a copied channel.
// g-*/t-*: output gain, pre-skip and end trimming variants.
// r-*: streams the port refuses (mapping families 2 and 255) and one with a packet the decoder rejects (e-*).
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {opusHead,opusPacketSamples,readOpusDemo,writeOggOpus} from './ogg-writer.mjs';
const ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/opus'),sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const vectors=resolve(process.argv[2]??'.build/opus-vectors/opus_newvectors');
const native=args=>execFileSync(ffmpeg,['-v','error','-nostdin','-y',...args],{maxBuffer:1<<28});
for(const file of readdirSync(out))if(/\.(ogg|opus|mkv|mka|webm)$/.test(file))rmSync(join(out,file));

/** The test vector streams used here (RFC 8251 set) and their SHA-256 digests. */
const VECTOR_SHA256={
 '02':'285deaf78e6b1ebdde7dc6a76af279a08bf0fa7a13e3a84e87ac3f76213626a6','03':'811b3d28483c781e4d1a0f8008bf73c3882c6c9cf8dedc65c0c14fa4239bb9d9',
 '04':'874b838699a471acd97bd13e11224a3ef71c95b018b85a9c93a41459a7185565','05':'9b13f677c61cfad9a94460f986401b843e07e3245265067580539d9d8f1ec230',
 '06':'65a779507949842232cfb6119db3ec8c056c05b80d65abb7a3ae9b06b443e33f','07':'ae7ae8f569807d4d964c574d7b1556e8b930307adfa9928942fe44f5e2bcc5f1',
 '08':'4de258de02ccc08c805b3d41414c3a0f2f607e57ea3a7a5cb9bef26c2f01eb01','10':'7288deb8d0e9e49f7f8ae50d6b4f2221294faa222b9db69161951b928e62435a',
 '11':'ee3cd3c6f420d803f563af6518851316696fd121932a191045349a615df7a249','12':'48df85083178e8fc9c31af3fa6d5b38377f0eb84da4931a8886af503b17a0218',
};
const loaded=new Map();
function vector(id){
 if(!loaded.has(id)){
  const bytes=readFileSync(join(vectors,`testvector${id}.bit`)),digest=sha(bytes);
  if(VECTOR_SHA256[id]!==digest)throw new Error(`testvector${id}.bit digest ${digest} differs from the pinned one`);
  loaded.set(id,readOpusDemo(bytes).filter(packet=>packet.length));
 }
 return loaded.get(id);
}
const runs=(id,ranges)=>ranges.flatMap(([start,end])=>vector(id).slice(start,end));
const entries=packets=>packets.map(data=>({data,samples:opusPacketSamples(data)}));
const manifest={generator:'tests/fixtures/opus/generate.mjs',vectors:{},files:{}};
function save(name,bytes,info){writeFileSync(join(out,name),bytes);manifest.files[name]={...info};}
function ogg(name,packets,head,info={},extra={}){save(name,writeOggOpus(entries(packets),{head,...extra}),{channels:head[9],...info});}
const stereo=(preSkip=0)=>opusHead({channels:2,preSkip});
const mono=(preSkip=0)=>opusHead({channels:1,preSkip});

// ---- native encoder (CELT-only) ----
const chirp='aevalsrc=exprs=0.4*sin(2*PI*(200+900*t)*t)+0.05*sin(2*PI*3000*t)|0.3*sin(2*PI*(700-200*t)*t)+0.1*(random(0)-0.5):s=48000:d=1.5';
native(['-f','lavfi','-i',chirp,'-c:a','opus','-strict','-2','-b:a','96k',join(out,'n-stereo.opus')]);
native(['-f','lavfi','-i','sine=f=523:d=1.2,aformat=channel_layouts=mono','-c:a','opus','-strict','-2','-b:a','32k','-opus_delay','10',join(out,'n-mono-10ms.ogg')]);
native(['-f','lavfi','-i',chirp,'-c:a','opus','-strict','-2','-b:a','160k','-opus_delay','2.5','-apply_phase_inv','0',join(out,'n-stereo-short.opus')]);
native(['-i',join(out,'n-stereo.opus'),'-c','copy','-fflags','+bitexact',join(out,'n-stereo.webm')]);
native(['-i',join(out,'n-mono-10ms.ogg'),'-c','copy','-fflags','+bitexact',join(out,'n-mono-10ms.mka')]);
for(const name of ['n-stereo.opus','n-mono-10ms.ogg','n-stereo-short.opus','n-stereo.webm','n-mono-10ms.mka'])manifest.files[name]={channels:name.startsWith('n-mono')?1:2};

// ---- RFC test vector runs ----
ogg('v-silk-nb.ogg',runs('02',[[40,60],[280,300],[595,615],[885,905]]),stereo());
ogg('v-silk-mb.ogg',runs('03',[[240,260],[505,525],[750,770]]),stereo());
ogg('v-silk-wb.ogg',runs('04',[[135,155],[635,655],[942,962]]),stereo());
ogg('v-hybrid-swb.ogg',runs('05',[[330,360],[1010,1040],[1350,1380]]),stereo());
ogg('v-hybrid-fb.ogg',runs('06',[[305,335],[930,960],[1245,1275]]),stereo());
// The same full-band hybrid runs through a mono OpusHead: stereo SILK and CELT frames downmixed by the decoder.
ogg('v-hybrid-fb-mono.ogg',runs('06',[[305,335],[930,960],[1245,1275]]),mono());
ogg('v-celt-all.ogg',runs('07',[[30,42],[140,150],[210,220],[280,290],[352,362],[425,435],[565,575],[708,718],[850,860],[990,1000],[1275,1285],[1558,1568],[1840,1850],[2124,2134],[2268,2278],[2552,2562],[3120,3130],[3968,3978]]),stereo());
ogg('v-redundancy.ogg',runs('08',[[0,120]]),stereo());
ogg('v-celt-hybrid.ogg',runs('10',[[20,50],[955,1000]]),stereo());
ogg('v-switch.ogg',runs('12',[[120,150],[205,225],[380,395],[600,615],[752,765],[820,835]]),mono());
ogg('v-celt-frames.ogg',runs('11',[[0,30]]),stereo());
native(['-i',join(out,'v-hybrid-swb.ogg'),'-c','copy','-fflags','+bitexact',join(out,'v-hybrid-swb.webm')]);
native(['-i',join(out,'v-switch.ogg'),'-c','copy','-fflags','+bitexact',join(out,'v-switch.mka')]);
native(['-i',join(out,'v-silk-wb.ogg'),'-c','copy','-fflags','+bitexact',join(out,'v-silk-wb.mkv')]);
manifest.files['v-hybrid-swb.webm']={channels:2};manifest.files['v-switch.mka']={channels:1};manifest.files['v-silk-wb.mkv']={channels:2};

// ---- multistream ----
/** A self-delimited code 0 packet (RFC 6716 appendix B): the TOC, the frame length, then the frame. */
function selfDelimited(packet){
 if((packet[0]&3)!==0)throw new Error('only code 0 packets are self-delimited here');
 const size=packet.length-1,length=size<252?[size]:[252+(size&3),(size-252-(size&3))>>2];
 return Uint8Array.from([packet[0],...length,...packet.subarray(1)]);
}
function multistream(streams){
 const count=Math.min(...streams.map(s=>s.length)),packets=[];
 for(let i=0;i<count;i++){
  const parts=streams.map((s,k)=>k<streams.length-1?selfDelimited(s[i]):s[i]);
  const duration=opusPacketSamples(streams[0][i]);
  if(streams.some(s=>opusPacketSamples(s[i])!==duration))throw new Error('mismatching sub-packet durations');
  const total=parts.reduce((a,p)=>a+p.length,0),packet=new Uint8Array(total);let at=0;for(const p of parts){packet.set(p,at);at+=p.length;}
  packets.push(packet);
 }
 return packets;
}
const pick=(id,predicate,count)=>vector(id).filter(predicate).slice(0,count);
const cfg=packet=>packet[0]>>3,isStereo=packet=>(packet[0]>>2)&1,code0=packet=>(packet[0]&3)===0;
// 5.1 (family 1): two coupled streams (SILK WB stereo, CELT FB stereo) and two mono ones (hybrid SWB, CELT FB), 20 ms each.
const s51=multistream([
 pick('04',p=>cfg(p)===9&&isStereo(p)&&code0(p),30),
 pick('11',p=>cfg(p)===31&&isStereo(p)&&code0(p),30),
 pick('05',p=>cfg(p)===13&&!isStereo(p)&&code0(p),30),
 pick('07',p=>cfg(p)===31&&!isStereo(p)&&code0(p),30),
]);
ogg('m-51.ogg',s51,opusHead({channels:6,preSkip:312,family:1,streams:4,coupled:2,mapping:[0,4,1,2,3,5]}));
native(['-i',join(out,'m-51.ogg'),'-c','copy','-fflags','+bitexact',join(out,'m-51.mka')]);
manifest.files['m-51.mka']={channels:6};
// Quad (family 1) from one stereo stream: the front left channel is silent (255), the rear right copies the front
// right (and takes the -6 dB output gain twice, as dec.c applies it after the copy).
ogg('m-quad-copy.ogg',runs('06',[[940,990]]),opusHead({channels:4,family:1,streams:1,coupled:1,mapping:[255,0,1,0],gain:-1536}));

// ---- gain, pre-skip and end trimming ----
ogg('g-wb-gain.ogg',runs('04',[[640,680]]),opusHead({channels:2,gain:640}));
const trim=runs('05',[[1350,1400]]),trimTotal=trim.reduce((a,p)=>a+opusPacketSamples(p),0);
ogg('t-trim.ogg',trim,stereo(312),{},{endGranule:trimTotal-700});
// End trimming by exactly the SILK resampler delay the decoder drains after the last packet.
const tail=runs('02',[[560,600]]);
ogg('t-drain.ogg',tail,mono());
const drained=native(['-i',join(out,'t-drain.ogg'),'-f','framecrc','-']).toString().trim().split('\n').at(-1).split(',').map(v=>v.trim());
const drain=Number(drained[3]);
ogg('t-drain.ogg',tail,mono(),{drain},{endGranule:tail.reduce((a,p)=>a+opusPacketSamples(p),0)-drain});

// ---- rejected packet and refused mapping families ----
const broken=runs('07',[[2200,2240]]).map((p,i)=>i===17?Uint8Array.of(0x03|(p[0]&0xfc),0x00):p);
ogg('e-badpacket.ogg',broken,stereo());
ogg('r-family255.ogg',runs('04',[[640,660]]),opusHead({channels:2,family:255,streams:1,coupled:1,mapping:[0,1]}));
// A silent channel after the channel of stream 0 takes over that stream's first output pointer (its zeroed ChannelMap),
// so Native leaves the real channel to uninitialized frame pool memory: refused.
ogg('r-silence-after.ogg',runs('06',[[940,960]]),opusHead({channels:4,family:1,streams:1,coupled:1,mapping:[0,1,255,0]}));
ogg('r-family2.ogg',runs('04',[[640,660]]).map(p=>p),opusHead({channels:4,family:2,streams:2,coupled:2,mapping:[0,1,2,3]}));

for(const [name,info] of Object.entries(manifest.files)){
 const bytes=readFileSync(join(out,name));
 info.bytes=bytes.length;info.sha256=sha(bytes);
 info.nativeF32le=name.startsWith('r-')?null:sha(native(['-i',join(out,name),'-f','f32le','-']));
}
manifest.vectors=Object.fromEntries([...loaded.keys()].sort().map(id=>[`testvector${id}.bit`,VECTOR_SHA256[id]]));
manifest.files=Object.fromEntries(Object.entries(manifest.files).sort(([a],[b])=>a<b?-1:1));
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
