import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {DcaBits,DcaDecoder,DcaParser,DcaUnsupportedError,InverseMdct,dcaAdpcmPredict,dcaChannelRemap,dcaConvertBitstream,dcaPacketParams,dcaVlcCodes,dcaVlcs,dcaWavMask,parseDcaCoreHeader} from '@edge-ffmpeg/avcodec';
import {detectRawDts,probeDtsBuffer,startsWithDtsSync} from '@edge-ffmpeg/containers';
import {parseArgv} from '@edge-ffmpeg/cli';
import {planDtsCommand,rescaleDeltaPts} from '../../packages/avformat/src/dts-decode.js';
import * as tables from '../../packages/avcodec/src/dca/tables.js';
import {Rng} from '../helpers/ac3-synth.js';
import {dtsFrameSizes,dtsTo14,dtsToLe,synthesizeDts} from '../helpers/dts-synth.js';
const F=Math.fround;
const decodeAll=(bytes:Uint8Array,options:{bitexact:boolean;coreOnly:boolean})=>{
  const parser=new DcaParser(),decoder=new DcaDecoder(options),packets=[...parser.push(bytes),...parser.flush()];
  return packets.map(packet=>decoder.decode(packet));
};
describe('DCA tables',()=>{
  it('match the pinned dcadata.c, dcahuff.c and dca_sample_rate_tab.h initializers',()=>{
    const strip=(text:string)=>text.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'');
    const data=strip(readFileSync('upstream/ffmpeg/libavcodec/dcadata.c','utf8')),huff=strip(readFileSync('upstream/ffmpeg/libavcodec/dcahuff.c','utf8'));
    const block=(src:string,name:string)=>{const start=src.indexOf(name+')')>=0?src.indexOf(name+')'):src.indexOf(name+'[');expect(start,name).toBeGreaterThan(0);const open=src.indexOf('{',start);let depth=0,i=open;for(;;i++){if(src[i]==='{')depth++;else if(src[i]==='}'&&!--depth)break;}return src.slice(open+1,i);};
    const ints=(text:string)=>(text.match(/[-+]?\d+/g)??[]).map(Number);
    const intTables:readonly (readonly [string,ArrayLike<number>])[]=[['ff_dca_bit_rates',tables.bitRates],['ff_dca_channels',tables.channels],['ff_dca_adpcm_vb',tables.adpcmVb],
      ['ff_dca_scale_factor_quant6',tables.scaleFactorQuant6],['ff_dca_scale_factor_quant7',tables.scaleFactorQuant7],['ff_dca_joint_scale_factors',tables.jointScaleFactors],
      ['ff_dca_quant_levels',tables.quantLevels],['ff_dca_lossy_quant',tables.lossyQuant],['ff_dca_lossless_quant',tables.losslessQuant],['ff_dca_high_freq_vq',tables.highFreqVq],
      ['ff_dca_fir_32bands_perfect_fixed',tables.fir32bandsPerfectFixed],['ff_dca_fir_32bands_nonperfect_fixed',tables.fir32bandsNonperfectFixed],['ff_dca_lfe_fir_64_fixed',tables.lfeFir64Fixed]];
    for(const [name,table] of intTables)expect([...Array.from(table)],name).toEqual(ints(block(data,name)));
    // Float initializers are double literals (decimal -> binary64 -> binary32); the LFE tables divide by 2^23 first.
    for(const [name,table] of [['ff_dca_fir_32bands_perfect',tables.fir32bandsPerfect],['ff_dca_fir_32bands_nonperfect',tables.fir32bandsNonperfect]] as const){
      const values=(block(data,name).match(/[-+]?\d+\.\d+E[-+]?\d+/gi)??[]).map(v=>F(Number(v)));
      expect(values.length).toBe(512);expect([...table]).toEqual(values);
    }
    for(const [name,table] of [['ff_dca_lfe_fir_64',tables.lfeFir64],['ff_dca_lfe_fir_128',tables.lfeFir128]] as const){
      const values=[...block(data,name).matchAll(/SCALE\(([^)]*)\)/g)].map(m=>F(Number(m[1])/(256*32768)));
      expect(values.length).toBe(256);expect([...table]).toEqual(values);
    }
    expect([...tables.sampleRates]).toEqual([0,8000,16000,32000,0,0,11025,22050,44100,0,0,12000,24000,48000,96000,192000]);
    const src=ints(block(huff,'ff_dca_vlc_src_tables'));
    expect([...tables.vlcSrcTables]).toEqual(src.slice(0,tables.vlcSrcTables.length));
  });
});
describe('DCA VLCs',()=>{
  it('assign canonical codes in listed order and decode every code of every core codebook',()=>{
    const codes=dcaVlcCodes(),vlcs=dcaVlcs();
    const books:[ReturnType<typeof dcaVlcs>['bitAllocation'][number],typeof codes.bitAllocation[number],number][]=[];
    codes.quantIndex.forEach((row,i)=>row.forEach((book,j)=>books.push([vlcs.quantIndex[i]![j]!,book,2])));
    codes.bitAllocation.forEach((book,i)=>books.push([vlcs.bitAllocation[i]!,book,2]));
    codes.scaleFactor.forEach((book,i)=>books.push([vlcs.scaleFactor[i]!,book,2]));
    codes.transitionMode.forEach((book,i)=>books.push([vlcs.transitionMode[i]!,book,1]));
    expect(books.length).toBe(1+3*4+7*5+5+5+4);
    for(const [vlc,book,depth] of books){
      // Naive restatement of ff_vlc_init_from_lengths: codes are consecutive in listing order, the tree is complete.
      let kraft=0;for(const code of book)kraft+=2**-code.length;expect(kraft).toBe(1);
      const sorted=[...book].sort((a,b)=>a.code*2**(32-a.length)-b.code*2**(32-b.length));expect(sorted).toEqual(book);
      for(const code of book){
        const bytes=new Uint8Array(8),bits=code.code*2**(64-code.length);
        for(let i=0;i<8;i++)bytes[i]=Math.floor(bits/2**(56-8*i))%256;
        const gb=new DcaBits(bytes);expect(vlc.decode(gb,depth)).toBe(code.symbol);expect(gb.count()).toBe(code.length);
      }
    }
  });
});
describe('DCA bitstream conversion and headers',()=>{
  it('converts little-endian and 14-bit representations back to the big-endian core frame',()=>{
    const be=synthesizeDts({seed:3,frames:3,amode:2,lfe:0,srCode:13,maxAbits:10,quiet:6}),sizes=dtsFrameSizes(be);
    for(const [name,bytes] of [['le',dtsToLe(be)],['14be',dtsTo14(be,sizes,false)],['14le',dtsTo14(be,sizes,true)]] as const){
      const out=new Uint8Array(bytes.length+64),n=dcaConvertBitstream(bytes,0,bytes.length,out,out.length);
      // One representation is converted per packet; every frame boundary stays on a word boundary here.
      const first=sizes[0]!;expect(n,name).toBeGreaterThanOrEqual(first);expect([...out.subarray(0,first)],name).toEqual([...be.subarray(0,first)]);
    }
    expect(dcaConvertBitstream(Uint8Array.of(1,2,3,4),0,4,new Uint8Array(8),8)).toBe(-1);
  });
  it('parses the core frame header and reports the first invalid field like ff_dca_parse_core_frame_header',()=>{
    const be=synthesizeDts({seed:4,frames:1,amode:9,lfe:2,srCode:8,npcmblocks:32,maxAbits:10,quiet:6});
    const {header,error}=parseDcaCoreHeader(new DcaBits(be));
    expect(error).toBeNull();expect([header.npcmblocks,header.audioMode,header.srCode,header.lfePresent,header.frameSize]).toEqual([32,9,8,2,dtsFrameSizes(be)[0]]);
    const patch=(byte:number,mask:number,value:number)=>{const copy=be.slice(0,32);copy[byte]=(copy[byte]!&~mask)|value;return parseDcaCoreHeader(new DcaBits(copy)).error;};
    expect(patch(0,0xff,0)).toBe('sync-word');
    expect(patch(4,0x7c,0)).toBe('deficit-samples');
    expect(patch(5,0x04,0)).toBe('pcm-blocks');
    expect(dcaPacketParams(be)).toEqual({duration:1024,sampleRate:44100});
    expect(dcaPacketParams(be.subarray(0,10))).toBeNull();
  });
  it('maps the core speakers to the WAV channel order (ff_dca_set_channel_layout)',()=>{
    // C L R Ls Rs LFE1 Cs -> FC FL FR SL SR LFE BC.
    expect(dcaWavMask(0b0111111)).toBe(0x60f);expect(dcaChannelRemap(0b0111111)).toEqual([1,2,0,5,3,4]);
    expect(dcaWavMask(0b1000110)).toBe(0x103);expect(dcaChannelRemap(0b1000110)).toEqual([1,2,6]);
  });
});
describe('DCA parser and probe',()=>{
  it('splits concatenated frames and drops leading junk regardless of the chunking',()=>{
    const be=synthesizeDts({seed:5,frames:6,amode:5,lfe:2,srCode:13,maxAbits:10,quiet:6}),sizes=dtsFrameSizes(be),junk=Uint8Array.from({length:37},(_,i)=>i*7+1);
    const stream=new Uint8Array(junk.length+be.length);stream.set(junk);stream.set(be,junk.length);
    for(const chunk of [1,7,1024,stream.length]){
      const parser=new DcaParser(),packets:Uint8Array[]=[];
      for(let at=0;at<stream.length;at+=chunk)packets.push(...parser.push(stream.subarray(at,at+chunk)));
      packets.push(...parser.flush());
      expect(packets.map(p=>p.length),`chunk ${chunk}`).toEqual(sizes);
      let at=0;for(const packet of packets){expect([...packet]).toEqual([...be.subarray(at,at+packet.length)]);at+=packet.length;}
    }
  });
  it('scores dts_probe like the pinned demuxer: markers after the first 4 KiB, consistent rates and a noisy signal',()=>{
    const be=synthesizeDts({seed:6,frames:40,amode:2,lfe:0,srCode:13,huffman:0.5,maxAbits:12,quiet:4});
    expect(probeDtsBuffer(be)).toBe(51);
    expect(probeDtsBuffer(be.subarray(0,4096))).toBe(0);
    expect(probeDtsBuffer(new Uint8Array(65536))).toBe(0);
    expect(startsWithDtsSync(be)).toBe(true);expect(startsWithDtsSync(dtsToLe(be))).toBe(true);expect(startsWithDtsSync(Uint8Array.of(0,0,0,0))).toBe(false);
  });
  it('detects undeclared raw DTS with leading data only on dts_probe\'s own score and when no higher-ranked format claims it',async()=>{
    const be=synthesizeDts({seed:6,frames:40,amode:2,lfe:0,srCode:13,huffman:0.5,maxAbits:12,quiet:4});
    const handle=(data:Uint8Array)=>({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
    const lead=(n:number,first=0x55)=>{const out=new Uint8Array(n+be.length);out.fill(first,0,n);out.set(be,n);return out;};
    const detect=(data:Uint8Array,url:string,otherFormat?:()=>Promise<boolean>)=>detectRawDts(handle(data),{maxReadBytes:65536,url,...(otherFormat?{otherFormat}:{})});
    const none=async()=>false,claimed=async()=>true;
    expect(await detect(lead(300),'/a.bin',none)).toBe(true);
    expect(await detect(lead(300),'/a.bin',claimed)).toBe(false);
    expect(await detect(lead(300),'/a.bin')).toBe(false);
    // MPEG-PS/ES start codes and ID3v2 tags are left to other formats.
    expect(await detect(Uint8Array.from([0,0,1,0xba,...lead(296)]),'/a.bin',none)).toBe(false);
    expect(await detect(Uint8Array.from([0x49,0x44,0x33,4,...lead(296)]),'/a.bin',none)).toBe(false);
    // No core sync word in the first 64 KiB: not probed further; the .dts extension bonus needs a leading sync word.
    expect(await detect(lead(70000),'/a.bin',none)).toBe(false);
    expect(await detect(new Uint8Array(8192).fill(0x55),'/a.dts',none)).toBe(false);
    // A leading sync word needs no callback.
    expect(await detect(be,'/a.bin')).toBe(true);
  });
});
describe('DCA decoding',()=>{
  it('the float (NEON emulation) and fixed-point filter banks agree within their precision',()=>{
    const bytes=synthesizeDts({seed:7,frames:6,amode:9,lfe:2,srCode:13,huffman:0.6,vq:0.4,joint:0.4,prediction:0.3,maxAbits:12,quiet:10});
    const flt=decodeAll(bytes,{bitexact:false,coreOnly:false}),fix=decodeAll(bytes,{bitexact:true,coreOnly:false});
    let peak=0;
    for(let f=0;f<flt.length;f++){
      const a=flt[f]!.frame!,b=fix[f]!.frame!;expect(a.samples).toBe(b.samples);
      for(let c=0;c<a.float!.length;c++)for(let i=0;i<a.samples;i++){
        const x=a.float![c]![i]!,y=b.fixed![c]![i]!/2147483648;peak=Math.max(peak,Math.abs(x));
        // The fixed path clips to 24 bits; the float path does not.
        if(Math.abs(x)<0.99)expect(Math.abs(x-y),`frame ${f} ch ${c} sample ${i}`).toBeLessThan(2e-5);
      }
    }
    expect(peak).toBeGreaterThan(1e-3);
  });
  it('the 32-point inverse MDCT is x[n] = sum X[k] cos(pi/32 (n - 31.5)(k + 0.5)) and ADPCM predicts from the four previous samples',()=>{
    const mdct=new InverseMdct(32),rng=new Rng(8),input=new Float32Array(32),out=new Float32Array(32);
    for(let t=0;t<50;t++){
      for(let k=0;k<32;k++)input[k]=F(((rng.next()%2000001)-1000000)/10);
      mdct.inverse(out,0,input,0,1);
      const scale=input.reduce((sum,x)=>sum+Math.abs(x),0);
      for(let n=0;n<32;n++){let s=0;for(let k=0;k<32;k++)s+=input[k]!*Math.cos(Math.PI/32*(n-31.5)*(k+0.5));expect(Math.abs(s-out[n]!)).toBeLessThan(scale*1e-6);}
    }
    const ptr=Int32Array.of(100000,-200000,300000,-400000,0);
    for(const index of [0,1,1234,4095]){
      const c=tables.adpcmVb.subarray(index*4,index*4+4),pred=ptr[3]!*c[0]!+ptr[2]!*c[1]!+ptr[1]!*c[2]!+ptr[0]!*c[3]!;
      expect(dcaAdpcmPredict(index,ptr,4)).toBe(Math.max(-8388608,Math.min(8388607,Math.floor((pred+4096)/8192))));
    }
  });
  it('refuses extension data Native would decode unless core_only is set, and reports header errors per packet',()=>{
    const xch=synthesizeDts({seed:9,frames:2,amode:9,lfe:2,srCode:13,maxAbits:10,quiet:6,extAudio:0,xchBlock:true});
    expect(()=>decodeAll(xch,{bitexact:false,coreOnly:false})).toThrow(DcaUnsupportedError);
    expect(decodeAll(xch,{bitexact:false,coreOnly:true}).every(result=>result.frame!==null)).toBe(true);
    // ext_audio_present without a findable XCH sync word: Native logs "XCH sync word not found" and decodes the core.
    const absent=synthesizeDts({seed:10,frames:2,amode:9,lfe:2,srCode:13,maxAbits:10,quiet:6,extAudio:0});
    expect(decodeAll(absent,{bitexact:false,coreOnly:false}).every(result=>result.frame!==null)).toBe(true);
    const exss=synthesizeDts({seed:11,frames:2,amode:2,lfe:0,srCode:13,maxAbits:10,quiet:6,exss:true});
    expect(()=>decodeAll(exss,{bitexact:false,coreOnly:false})).toThrow(/extension substreams/);
    const lff=decodeAll(synthesizeDts({seed:12,frames:2,amode:2,lfe:1,srCode:13,maxAbits:10,quiet:6}),{bitexact:true,coreOnly:false});
    expect(lff.map(result=>result.error)).toEqual(['einval','einval']);
    const decoder=new DcaDecoder({bitexact:false,coreOnly:false});
    expect(decoder.decode(new Uint8Array(8)).error).toBe('invalid');
    expect(decoder.decode(new Uint8Array(64)).frame===null).toBe(true);
  });
});
describe('DTS frame timestamps from Matroska',()=>{
  it('av_rescale_delta keeps the running sample count within half a millisecond and resets on gaps',()=>{
    const tb={num:1n,den:1000n};
    for(const [rate,n] of [[44100,512],[22050,512],[48000,2048],[8000,512]] as const){
      // Native's Matroska muxer stores round(k * n / rate) ms; the decoder clock recovers k * n.
      const count=60,samples=new Array<number>(count).fill(n),pts=samples.map((_,k)=>BigInt(Math.round(k*n*1000/rate)));
      expect(rescaleDeltaPts(pts,tb,rate,samples),`${rate}`).toEqual(samples.map((_,k)=>BigInt(k*n)));
    }
    // A 100 ms gap restarts from the rounded timestamp (simple round: av_rescale_q, nearest).
    const samples=[512,512,512],out=rescaleDeltaPts([0n,12n,123n],tb,44100,samples);
    expect(out).toEqual([0n,512n,BigInt(Math.round(123*44.1))]);
    // A timestamp more than half a tick away from the count also takes the simple round.
    expect(rescaleDeltaPts([0n,20n],tb,44100,[512,512])).toEqual([0n,882n]);
  });
});
describe('DTS command planning',()=>{
  const plan=(argv:string)=>planDtsCommand(parseArgv(argv.split(' ')));
  it('accepts the decoder options, output formats and stream copy, and refuses the rest before any input is read',()=>{
    expect(plan('-i /a.dts -f s16le /b.raw')).toMatchObject({format:'s16le',codec:'pcm_s16le',coreOnly:false,decoderBitexact:false});
    expect(plan('-core_only 1 -flags +bitexact -i /a.dts /b.wav')).toMatchObject({format:'wav',codec:'pcm_s16le',coreOnly:true,decoderBitexact:true});
    expect(plan('-bitexact -core_only true -i /a.dts -c:a pcm_s32le -f framemd5 /b.md5')).toMatchObject({format:'framemd5',codec:'pcm_s32le',coreOnly:true,decoderBitexact:true});
    expect(plan('-i /a.dts -c copy /b.dts')).toMatchObject({format:'dts',codec:'copy'});
    expect(plan('-i /a.dts -f f32le /b.raw')).toMatchObject({codec:'pcm_f32le'});
    for(const [argv,message] of [['-i /a.dts /b.dts',/dca \(DTS\) encoder/],['-i /a.dts -c:a copy -f wav /b.wav',/stream copy/],['-flags +gray -i /a.dts -f s16le /b.raw',/decoder flags/],
      ['-core_only 2 -i /a.dts -f s16le /b.raw',/core_only/],['-downmix stereo -i /a.dts -f s16le /b.raw',/downmix/],['-channel_order coded -i /a.dts -f s16le /b.raw',/channel_order/],
      ['-i /a.dts -ar 44100 -f s16le /b.raw',/rate conversion/],['-i /a.dts -f s16le -c:a pcm_s32le /b.raw',/must match/],['-i /a.dts /b.mp3',/requires -f/],
      ['-cpuflags 0 -i /a.dts -f s16le /b.raw',/cpuflags/],['-bitexact -i /a.dts -c copy /b.dts',/no effect on stream copy/]] as const)
      expect(()=>plan(argv),argv).toThrow(message);
    expect(planDtsCommand(parseArgv(['-f','matroska','-i','/a.mkv','-f','framemd5','/b.md5']),'matroska')).toMatchObject({format:'framemd5'});
    expect(()=>planDtsCommand(parseArgv(['-i','/a.mkv','/b.wav']),'matroska')).toThrow(/WAV output of Matroska/);
    expect(()=>planDtsCommand(parseArgv(['-f','dts','-i','/a.mkv','-f','s16le','/b.raw']),'matroska')).toThrow(/input format/);
  });
});
