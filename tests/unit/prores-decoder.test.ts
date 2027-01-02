import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {afterAll,describe,expect,it} from 'vitest';
import {PRORES_CODEC_TAGS,PRORES_IDCT_10,PRORES_IDCT_12,ProresDecodeError,ProresDecoder,proresIdctPut} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {buildProresFrame,encodePlane,randomFrame,reconstructBlock,reconstructProres,rng,sliceLayout,writeProresMov} from '../helpers/prores-synth.js';
import type {SynthFrame} from '../helpers/prores-synth.js';

const fixtures=resolve('tests/fixtures/prores');
const HQ_LUMA=[4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,5,4,4,4,4,4,4,5,5,4,4,4,4,4,5,5,6,4,4,4,4,5,5,6,7,4,4,4,4,5,6,7,7,4,4,4,4,5,6,7,7,4,4,4,5,6,7,7,8].slice(0,64);
const PROXY_LUMA=[4,7,9,11,13,14,15,63,7,7,11,12,14,15,63,63,9,11,13,14,15,63,63,63,11,11,13,14,63,63,63,63,11,13,14,63,63,63,63,63,13,14,63,63,63,63,63,63,13,63,63,63,63,63,63,63,63,63,63,63,63,63,63,63];

/** The port's frame as plain sample arrays. */
function decodeFrame(frame:SynthFrame,tag:string):{readonly planes:readonly number[][];readonly pixelFormat:string}{
  const decoded=new ProresDecoder({codecTag:tag,width:frame.width,height:frame.height,maxPixels:1<<24}).decode(buildProresFrame(frame));
  return {planes:decoded.planes.map(plane=>Array.from(plane)),pixelFormat:decoded.pixelFormat};
}

describe('ProRes transform',()=>{
  it('matches the matrix-form restatement (with the DC-only row shortcut) at both depths',()=>{
    const random=rng(7);
    for(const depth of [10,12] as const)for(let n=0;n<400;n++){
      const coefficients=Array.from({length:64},(_,i)=>i===0?Math.round((random()*2-1)*800):random()<(n%4)/4?Math.round((random()*2-1)*(n%3?40:400)):0);
      const qmat=Array.from({length:64},()=>1+Math.floor(random()*(n%5?8:80)));
      const block=Int16Array.from(coefficients),out=new Uint16Array(8*12);
      proresIdctPut(out,2,12,block,0,Int16Array.from(qmat),depth===10?PRORES_IDCT_10:PRORES_IDCT_12);
      const expected=reconstructBlock(coefficients,qmat,depth),actual:number[]=[];
      for(let y=0;y<8;y++)for(let x=0;x<8;x++)actual.push(out[2+y*12+x]!);
      expect(actual,`${depth} ${n}`).toEqual(expected);
    }
  });
  it('wraps int16 products and 32-bit sums like the C code, and clips to [4, 1019] / [4, 4091]',()=>{
    // 84 * 512 = 43008 wraps to -22528 in the scaled matrix; a coefficient of 2000 times 200 wraps again in the block.
    const block=new Int16Array(64);block[0]=2000;block[1]=-1500;block[9]=32767;
    const qmat=new Int16Array(64).fill(200);qmat[9]=43008;
    const out=new Uint16Array(64);
    proresIdctPut(out,0,8,block.slice(),0,qmat,PRORES_IDCT_12);
    // Restated with BigInt.asIntN for every store: dequantised values, then the 32-bit butterflies.
    const s16=(v:bigint)=>BigInt.asIntN(16,v),s32=(v:bigint)=>BigInt.asIntN(32,v);
    const b=Array.from(block,(v,i)=>s16(BigInt(v)*BigInt(qmat[i]!)));
    const W=[32767n,45451n,42813n,38531n,32767n,25746n,17734n,9041n];
    const rowPass=(r:bigint[],shift:bigint,bias:bigint,column:boolean):bigint[]=>{
      if(!column&&r.slice(1).every(v=>v===0n))return new Array<bigint>(8).fill(s16((r[0]!+1n)>>1n));
      const a0=s32(W[4]!*(column?r[0]!+bias:r[0]!)+(column?0n:bias)),a=[a0,a0,a0,a0];
      a[0]=s32(a[0]!+W[2]!*r[2]!+W[4]!*r[4]!+W[6]!*r[6]!);a[1]=s32(a[1]!+W[6]!*r[2]!-W[4]!*r[4]!-W[2]!*r[6]!);
      a[2]=s32(a[2]!-W[6]!*r[2]!-W[4]!*r[4]!+W[2]!*r[6]!);a[3]=s32(a[3]!-W[2]!*r[2]!+W[4]!*r[4]!-W[6]!*r[6]!);
      const o=[s32(W[1]!*r[1]!+W[3]!*r[3]!+W[5]!*r[5]!+W[7]!*r[7]!),s32(W[3]!*r[1]!-W[7]!*r[3]!-W[1]!*r[5]!-W[5]!*r[7]!),s32(W[5]!*r[1]!-W[1]!*r[3]!+W[7]!*r[5]!+W[3]!*r[7]!),s32(W[7]!*r[1]!-W[5]!*r[3]!+W[3]!*r[5]!-W[1]!*r[7]!)];
      return [0,1,2,3,3,2,1,0].map((k,i)=>s16(s32(i<4?a[k]!+o[k]!:a[k]!-o[k]!)>>shift));
    };
    for(let r=0;r<8;r++)b.splice(r*8,8,...rowPass(b.slice(r*8,r*8+8),16n,1n<<15n,false));
    for(let c=0;c<8;c++)b[c]=s16(b[c]!+8192n);
    const expected=new Array<number>(64);
    for(let c=0;c<8;c++){const col=rowPass([0,1,2,3,4,5,6,7].map(r=>b[r*8+c]!),17n,2n,true);col.forEach((v,r)=>{expected[r*8+c]=Math.min(4091,Math.max(4,Number(v)));});}
    expect(Array.from(out)).toEqual(expected);
  });
});

describe('ProRes decoder',()=>{
  const cases:{name:string;frame:Omit<SynthFrame,'pictures'>;tag:string;depth:10|12;format:string}[]=[
    {name:'422 10-bit progressive',frame:{width:48,height:32,chroma444:false,frameType:0,log2SliceWidth:3,lumaMatrix:HQ_LUMA,chromaMatrix:PROXY_LUMA},tag:'apcn',depth:10,format:'yuv422p10le'},
    {name:'444 12-bit progressive, odd size',frame:{width:37,height:21,chroma444:true,frameType:0,log2SliceWidth:1,lumaMatrix:PROXY_LUMA},tag:'ap4h',depth:12,format:'yuv444p12le'},
    {name:'422 12-bit (ap4h tag), default matrices',frame:{width:64,height:16,chroma444:false,frameType:0,log2SliceWidth:2},tag:'ap4x',depth:12,format:'yuv422p12le'},
    {name:'444 10-bit (apch tag), one macroblock per slice',frame:{width:40,height:40,chroma444:true,frameType:0,log2SliceWidth:0,chromaMatrix:HQ_LUMA,lumaMatrix:HQ_LUMA},tag:'apch',depth:10,format:'yuv444p10le'},
    {name:'interlaced top field first, odd height',frame:{width:33,height:35,chroma444:false,frameType:1,log2SliceWidth:3,lumaMatrix:HQ_LUMA},tag:'apco',depth:10,format:'yuv422p10le'},
    {name:'interlaced bottom field first, 4:4:4',frame:{width:32,height:64,chroma444:true,frameType:2,log2SliceWidth:1,lumaMatrix:HQ_LUMA},tag:'ap4h',depth:12,format:'yuv444p12le'},
    {name:'reserved frame type 3 decodes like bottom field first',frame:{width:16,height:32,chroma444:false,frameType:3,log2SliceWidth:0},tag:'apcs',depth:10,format:'yuv422p10le'},
  ];
  for(const entry of cases)it(`decodes synthesized ${entry.name} like the restated reconstruction`,()=>{
    const random=rng(entry.name.length*31+entry.depth);
    for(let n=0;n<6;n++){
      const frame=randomFrame(random,entry.frame,i=>({qscale:[1,4,17,128,129,160,224,0,255][(i+n)%9]!,density:n%2?0.15:0.4,maxLevel:n%3?30:600,maxDc:n%3?200:2000,explicitV:(i+n)%3===0}));
      const decoded=decodeFrame(frame,entry.tag);
      expect(decoded.pixelFormat).toBe(entry.format);
      expect(decoded.planes,`${entry.name} ${n}`).toEqual(reconstructProres(frame,entry.depth).planes);
    }
  });
  it('lays out slices like decode_picture_header (power-of-two runs per row)',()=>{
    expect(sliceLayout(232,48,0,3).slices.filter(slice=>slice.mbY===0).map(slice=>slice.count)).toEqual([8,4,2,1]);
    expect(sliceLayout(93,37,1,3).mbHeight).toBe(2);
    expect(sliceLayout(1,1,0,0).slices).toEqual([{mbX:0,mbY:0,count:1}]);
  });
  it('decodes empty chroma scans (grey) and long exp-Golomb codewords',()=>{
    const frame:SynthFrame={width:16,height:16,chroma444:false,frameType:0,log2SliceWidth:0,pictures:[[{qscale:2,planes:[[...Array.from({length:256},(_,i)=>i%64===0?5000-i:i%7===0?(i%2?-3000:3000):0)],new Array<number>(128).fill(0),new Array<number>(128).fill(0)],override:[null,new Uint8Array(0),new Uint8Array(0)]}]]};
    const decoded=decodeFrame(frame,'apcn');
    expect(decoded.planes).toEqual(reconstructProres(frame,10).planes);
    expect(new Set(decoded.planes[1])).toEqual(new Set([512]));
  });
  it('raises packet, slice and unsupported errors where Native drops, damages or where the port stops',()=>{
    const base:SynthFrame=randomFrame(rng(3),{width:32,height:16,chroma444:false,frameType:0,log2SliceWidth:0},()=>({qscale:4,density:0.3,maxLevel:20,maxDc:100}));
    const packet=buildProresFrame(base);
    const decoder=()=>new ProresDecoder({codecTag:'apcn',width:32,height:16,maxPixels:1<<20});
    const expectKind=(data:Uint8Array,kind:string,message:RegExp)=>{
      let error:unknown;try{decoder().decode(data);}catch(caught){error=caught;}
      expect(error).toBeInstanceOf(ProresDecodeError);expect((error as ProresDecodeError).kind).toBe(kind);expect((error as Error).message).toMatch(message);
    };
    expectKind(packet.slice(0,27),'packet',/invalid frame header/);
    const tag=packet.slice();tag[4]=0x78;expectKind(tag,'packet',/invalid frame header/);
    const version=packet.slice();version[11]=2;expectKind(version,'packet',/unsupported version: 2/);
    const alphaMode=packet.slice();alphaMode[8+17]=3;expectKind(alphaMode,'packet',/Invalid alpha mode 3/);
    const alpha=packet.slice();alpha[8+17]=1;expectKind(alpha,'unsupported',/alpha planes/);
    const header=packet.slice();header[8]=0xff;expectKind(header,'packet',/wrong header size/);
    const slices=packet.slice();slices[8+20+7]=0x40;expectKind(slices,'packet',/unsupported slice resolution/);
    const sliceHeight=packet.slice();sliceHeight[8+20+7]=0x01;expectKind(sliceHeight,'packet',/unsupported slice resolution/);
    const picture=packet.slice();picture[8+20]=0x20;expectKind(picture,'packet',/wrong picture header size/);
    const size=packet.slice();size[8+20+1]=0x7f;expectKind(size,'packet',/wrong picture data size/);
    const tiny=packet.slice();tiny[8+20+8]=0;tiny[8+20+9]=3;expectKind(tiny,'packet',/wrong slice data size/);
    // One damaged slice (its luma size beyond the slice) among two: Native keeps the frame with that slice undecoded.
    const damaged=packet.slice(),first=8+20+8+4;damaged[first+2]=0xff;expectKind(damaged,'slice',/1 of 2 slices are damaged.*invalid plane data size/);
    // Every slice damaged: decode_picture returns the first slice's error and the packet is dropped.
    const both=damaged.slice(),second=first+((packet[8+20+8]!<<8)|packet[8+20+9]!);both[second+2]=0xff;expectKind(both,'packet',/error decoding picture/);
    // An interlaced frame holding only its first field.
    const field=buildProresFrame({...randomFrame(rng(4),{width:16,height:32,chroma444:false,frameType:1,log2SliceWidth:0},()=>({qscale:4,density:0.3,maxLevel:20,maxDc:100}))});
    const picSize=(field[8+20+1]!<<24|field[8+20+2]!<<16|field[8+20+3]!<<8|field[8+20+4]!)>>>0;
    expect(()=>new ProresDecoder({codecTag:'apch',width:16,height:32,maxPixels:1<<20}).decode(field.slice(0,8+20+picSize))).toThrow(/single field/);
    expect(()=>new ProresDecoder({codecTag:'apch',width:16,height:32,maxPixels:100}).decode(field)).toThrow(RangeError);
  });
  it('codes AC positions past the last coefficient as damaged (ac tex damaged)',()=>{
    // A run that jumps beyond 64 << log2(blocks): the plane bytes of a valid plane with an extra huge run appended.
    const plane=encodePlane([10,...new Array<number>(63).fill(0)],1,[...Array(64).keys()]);
    const bad=new Uint8Array([...plane,0x00,0x00,0x01,0xff]);
    const frame:SynthFrame={width:16,height:16,chroma444:false,frameType:0,log2SliceWidth:0,pictures:[[{qscale:1,planes:[new Array<number>(256).fill(0),new Array<number>(128).fill(0),new Array<number>(128).fill(0)],override:[bad,null,null]}]]};
    expect(()=>decodeFrame(frame,'apcn')).toThrow(/ac tex damaged|codeword longer/);
  });
  it('selects the depth from the codec tag and the chroma format from the frame header',()=>{
    expect(PRORES_CODEC_TAGS).toEqual(['apch','apcn','apcs','apco','ap4h','ap4x']);
    for(const tag of PRORES_CODEC_TAGS)expect(new ProresDecoder({codecTag:tag,width:16,height:16,maxPixels:256}).bitsPerRawSample).toBe(tag.startsWith('ap4')?12:10);
  });
});

describe('ProRes MOV route',()=>{
  const root=mkdtempSync(join(tmpdir(),'edge-prores-unit-'));
  afterAll(()=>rmSync(root,{recursive:true,force:true}));
  const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
  const run=async(args:readonly string[])=>{
    const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
    return new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget}).exec(args);
  };
  for(const file of ['proxy.mov','audio.mov','alpha.mov','interlaced-tff.mov'])copyFileSync(join(fixtures,file),join(root,file));
  it('keeps the committed fixtures pinned by the manifest',()=>{
    const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{sha256:string;bytes:number}>};
    expect(Object.keys(manifest.files).length).toBe(28);
    for(const [name,entry] of Object.entries(manifest.files)){const bytes=readFileSync(join(fixtures,name));expect(bytes.length,name).toBe(entry.bytes);expect(createHash('sha256').update(bytes).digest('hex'),name).toBe(entry.sha256);}
  });
  it('decodes a synthesized MOV to rawvideo like the restated reconstruction, with the stream dimensions and duplicates',async()=>{
    const frame=randomFrame(rng(11),{width:24,height:18,chroma444:false,frameType:0,log2SliceWidth:1,lumaMatrix:HQ_LUMA},()=>({qscale:3,density:0.3,maxLevel:40,maxDc:300}));
    writeFileSync(join(root,'synth.mov'),writeProresMov([buildProresFrame(frame),buildProresFrame(frame)],{tag:'apcn',width:24,height:18,timescale:25,duration:1}));
    const result=await run(['-i','/synth.mov','-f','rawvideo','/synth.yuv']);
    expect(result.exitCode,JSON.stringify(result.diagnostics.at(-1))).toBe(0);
    const expected=reconstructProres(frame,10).planes.flat(),bytes=readFileSync(join(root,'synth.yuv'));
    expect(bytes.length).toBe(expected.length*2*2);
    const samples=Array.from({length:expected.length},(_,i)=>bytes.readUInt16LE(i*2));
    expect(samples).toEqual(expected);
  });
  it('refuses alpha, audio mapped by framemd5, decoder overrides, conversions, filters and seeking before any output',async()=>{
    const refusals:[readonly string[],RegExp][]=[
      [['-i','/alpha.mov','-f','framemd5','/o1'],/alpha planes/],
      [['-i','/audio.mov','-f','framemd5','/o2'],/audio track/],
      [['-i','/audio.mov','-map','0','-f','rawvideo','/o3'],/-map 0 .* audio/],
      [['-i','/audio.mov','-map','0:v','-map','0:a','-f','framemd5','/o4'],/Several -map/],
      [['-i','/audio.mov','-map','0:1','-f','framemd5','/o5'],/does not select the ProRes track/],
      [['-flags','gray','-i','/proxy.mov','-f','rawvideo','/o6'],/-flags on ProRes input/],
      [['-idct','simple','-i','/proxy.mov','-f','rawvideo','/o7'],/-idct on ProRes input/],
      [['-skip_alpha','1','-i','/proxy.mov','-f','rawvideo','/o8'],/-skip_alpha/],
      [['-c:v','prores_raw','-i','/proxy.mov','-f','rawvideo','/o9'],/prores_raw decoder is not implemented/],
      [['-i','/proxy.mov','-pix_fmt','yuv420p','-f','rawvideo','/o10'],/Converting decoded ProRes to yuv420p/],
      [['-i','/proxy.mov','-vf','hflip','-f','rawvideo','/o11'],/-vf on decoded ProRes/],
      [['-ss','0.04','-i','/proxy.mov','-f','rawvideo','/o12'],/-ss on ProRes MOV input/],
      [['-i','/proxy.mov','-c:v','rawvideo','-c:a','pcm_s16le','-f','framemd5','/o13'],/-c:a pcm_s16le on decoded ProRes/],
      [['-i','/proxy.mov','-flags','+bitexact','-f','rawvideo','/o14'],/-flags on decoded ProRes output/],
      // -fps_mode on a mov input to rawvideo/framecrc belongs to the MP4 H.264 route, which refuses it without I/O here.
      [['-i','/proxy.mov','-fps_mode','passthrough','-f','rawvideo','/o16'],/H264 codec module is not configured/],
      [['-i','/proxy.mov','-fps_mode','passthrough','-f','framemd5','/o22'],/-fps_mode on decoded ProRes MOV input is not implemented/],
      // -vn with the audio track auto-mapped by framecrc/framemd5 or mapped by -map 0: Native writes the audio stream.
      [['-i','/audio.mov','-vn','-f','framecrc','/o17'],/-vn on ProRes MOV input leaves the input's audio stream/],
      [['-i','/audio.mov','-vn','-map','0','-f','framemd5','/o18'],/-vn on ProRes MOV input leaves the input's audio stream/],
    ];
    for(const [args,message] of refusals){
      const result=await run(['-y',...args]);
      expect(result.exitCode,args.join(' ')).toBe(1);
      expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
      expect(existsSync(join(root,args.at(-1)!.slice(1))),args.join(' ')).toBe(false);
    }
    const none=await run(['-y','-i','/proxy.mov','-vn','-f','rawvideo','/o15']);
    expect(none.exitCode).toBe(234);
    // No stream is left when rawvideo (no default audio encoder), -an or a video map drops the audio track.
    for(const [index,args] of [['-vn','-f','rawvideo'],['-vn','-an','-f','framecrc'],['-vn','-map','0:v','-f','framemd5']].entries()){
      const empty=await run(['-y','-i','/audio.mov',...args,`/o${19+index}`]);
      expect(empty.exitCode,args.join(' ')).toBe(234);
      expect(existsSync(join(root,`o${19+index}`)),args.join(' ')).toBe(false);
    }
  });
  it('accepts thread options, declared formats, -c:v prores, -pix_fmt of the decoded format and frame limits',async()=>{
    const first=await run(['-y','-threads','1','-thread_type','slice','-f','mov','-c:v','prores','-i','/interlaced-tff.mov','-pix_fmt','yuv422p10le','-frames:v','2','-f','framemd5','-bitexact','/a.md5']);
    expect(first.exitCode,JSON.stringify(first.diagnostics.at(-1))).toBe(0);
    const lines=readFileSync(join(root,'a.md5'),'utf8').trim().split('\n').filter(line=>!line.startsWith('#'));
    expect(lines.length).toBe(2);
    const second=await run(['-y','-i','/proxy.mov','/b.yuv']);
    expect(second.exitCode).toBe(0);expect(readFileSync(join(root,'b.yuv')).length).toBe(5*64*48*2*2);
  });
});
