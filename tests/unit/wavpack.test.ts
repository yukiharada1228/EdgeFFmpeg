import {describe,expect,it} from 'vitest';
import {WavpackDecoder,WP_EXP2_TABLE,WP_LOG2_TABLE,wpExp2,wpLog2} from '@edge-ffmpeg/avcodec';
import type {WavpackDecodedFrame} from '@edge-ffmpeg/avcodec';
import {apeTag,matroskaWavpackBlock,muxWv,openWvDemux,parseWvHeader,probeWvBuffer} from '@edge-ffmpeg/containers';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {planWavpackCommand,wavpackFrameToPcm} from '../../packages/avformat/src/wavpack-decode.js';
import {synthesizeWavpack} from '../helpers/wavpack-synth.js';

/** A provider that returns short reads (at most 5 bytes), as ReadHandle allows. */
const memory=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,5));}});
/** Little-endian bit writer (the WavPack bitstream order). */
class Bits {
  bytes:number[]=[];n=0;
  put(value:number,count:number){for(let i=0;i<count;i++){if(!(this.n&7))this.bytes.push(0);if((value>>i)&1)this.bytes[this.bytes.length-1]!|=1<<(this.n&7);this.n++;}}
  unary(t:number){for(let i=0;i<t;i++)this.put(1,1);this.put(0,1);}
}
/** A block: 32-byte header plus sub-blocks [id, payload]. */
function block(samples:number,flags:number,subs:readonly (readonly [number,number[]])[],blockIdx=0):Uint8Array{
  const body:number[]=[];
  for(const [id,payload] of subs){const odd=payload.length&1;body.push(id|(odd?0x40:0),(payload.length+odd)>>1,...payload);if(odd)body.push(0);}
  const out=new Uint8Array(32+body.length),view=new DataView(out.buffer);
  out.set([0x77,0x76,0x70,0x6b]);view.setUint32(4,body.length+24,true);view.setUint16(8,0x410,true);view.setUint32(12,samples,true);view.setUint32(16,blockIdx,true);view.setUint32(20,samples,true);view.setUint32(24,flags>>>0,true);
  out.set(body,32);return out;
}
const le16=(v:number)=>[v&255,v>>8&255];
/** A run of `count` zero residuals: medians of zero select wv_get_value's run-length branch (unary t, then t-1 bits). */
function zeroRun(count:number):number[]{
  const w=new Bits(),t=32-Math.clz32(count);
  w.unary(t);w.put(count&((1<<(t-1))-1),t-1);
  // Padding so that get_bits_left stays positive.
  w.put(0,32);return w.bytes;
}

describe('WavPack tables and header helpers',()=>{
  it('wp_exp2 and wp_log2 agree with a naive restatement of the wavpack.h formulas',()=>{
    const naiveExp2=(v16:number)=>{
      const v=v16>=0x8000?v16-0x10000:v16,mag=Math.abs(v),exponent=Math.floor(mag/256);
      if(exponent>31)return -2147483648;
      const mantissa=256+WP_EXP2_TABLE[mag%256]!,value=exponent>9?mantissa*2**(exponent-9):Math.floor(mantissa/2**(9-exponent));
      return v<0?-value|0:value|0;
    };
    for(let v=0;v<0x10000;v++)expect(wpExp2(v),String(v)).toBe(naiveExp2(v));
    const naiveLog2=(x:number)=>{
      if(x===0)return 0;if(x===1)return 256;
      const y=(x+Math.floor(x/512))%2**32;let bits=0;while(2**bits<=y)bits++;
      const index=bits<9?(y*2**(9-bits))%256:Math.floor(y/2**(bits-9))%256;
      return bits*256+WP_LOG2_TABLE[index]!;
    };
    for(const x of [0,1,2,3,255,256,511,512,513,1000,65535,65536,1<<20,0x7fffffff,0x80000000,0xfffffdff,0xfffffe00,0xffffffff])expect(wpLog2(x),String(x)).toBe(naiveLog2(x));
    for(let x=0;x<200000;x+=37)expect(wpLog2(x)).toBe(naiveLog2(x));
  });
  it('parses block headers and applies the wv_probe bounds',()=>{
    const head=block(1000,0x1800|(9<<23),[[10,[0,0]]],5000);
    const header=parseWvHeader(head)!;
    expect(header).toMatchObject({blocksize:head.length-32,version:0x410,totalSamples:1000,blockIdx:5000,samples:1000,initial:true,final:true});
    const probe=(version:number,size:number)=>{const b=new Uint8Array(64);b.set(head.subarray(0,32));const v=new DataView(b.buffer);v.setUint16(8,version,true);v.setUint32(4,size,true);return probeWvBuffer(b);};
    expect([probe(0x401,100),probe(0x402,100),probe(0x410,100),probe(0x411,100)]).toEqual([0,100,100,0]);
    expect([probe(0x410,23),probe(0x410,24),probe(0x410,1048576),probe(0x410,1048577)]).toEqual([0,100,100,0]);
    expect(probeWvBuffer(head.subarray(0,32))).toBe(0);
    const bad=Uint8Array.from(head);bad[0]=0x57;expect(parseWvHeader(bad)).toBeNull();
  });
});

describe('WavPack decoder',()=>{
  /** Naive restatement of wv_unpack_mono with every residual zero (no weight update on the first term's zero input). */
  function naiveMono(terms:readonly {value:number;delta:number;weight:number;samples:number[]}[],count:number,s16:boolean):number[]{
    const state=terms.map(term=>({...term,hist:Array.from({length:8},(_,i)=>term.samples[i]??0)}));
    const out:number[]=[];
    for(let n=0;n<count;n++){
      let t=0,s=0;const pos=n%8;
      for(const term of state){
        let a:number,j:number;
        if(term.value>8){a=term.value%2?2*term.hist[0]!-term.hist[1]!:Math.floor((3*term.hist[0]!-term.hist[1]!)/2);term.hist[1]=term.hist[0]!;j=0;}
        else{a=term.hist[pos]!;j=(pos+term.value)%8;}
        // s16p keeps the product in 32 bits; every value here stays far below that range.
        s=t+Math.floor((term.weight*a+512)/1024);
        if(a!==0&&t!==0)term.weight+=(Math.sign(a)===Math.sign(t)?1:-1)*term.delta;
        term.hist[j]=t=s;
      }
      out.push(s16?((s<<16)>>16):s);
    }
    return out;
  }
  it('reproduces the decorrelation passes (terms 1-8, 17, 18) on zero residuals, for s16p and s32p (24-bit) blocks',()=>{
    const samples=300;
    for(const [bits,flags] of [[16,1],[24,2]] as const){
      // Weights travel as int8 t: weight = 8t, plus (8t + 64) >> 7 when positive.
      const terms=[{value:18,delta:2,t:-5,samples:[300,250]},{value:17,delta:3,t:12,samples:[-20,-25]},{value:3,delta:2,t:37,samples:[1000,-400,77]},{value:1,delta:1,t:60,samples:[-3000]},{value:8,delta:4,t:-25,samples:[5,6,7,8,9,10,11,12]}];
      const weightByte=(term:{t:number})=>term.t&255;
      const actual=terms.map(term=>({...term,weight:term.t>0?term.t*8+Math.floor((term.t*8+64)/128):term.t*8}));
      // Decorrelation samples travel as wp_log2-coded int16: choose values that wp_exp2(wp_log2(x)) keeps.
      const coded=(x:number)=>{const l=wpLog2(Math.abs(x));return x<0?(-l)&0xffff:l;};
      const exact=actual.map(term=>({...term,samples:term.samples.map(x=>wpExp2(coded(x)))}));
      const decSamples:number[]=[];for(let i=terms.length-1;i>=0;i--)for(const x of terms[i]!.samples)decSamples.push(...le16(coded(x)));
      const data=block(samples,flags|0x4|0x1800|(9<<23),[
        [2,[...terms].reverse().map(term=>((term.value+5)&0x1f)|term.delta<<5)],
        [3,[...terms].reverse().map(weightByte)],
        [4,decSamples],[5,[0,0,0,0,0,0]],[10,zeroRun(samples)],
      ]);
      const result=new WavpackDecoder().decode(data);
      expect(result.error,result.messages.join('; ')).toBeNull();
      const frame=result.frame!;
      expect(frame).toMatchObject({samples,channels:1,channelMask:4n,sampleRate:44100,sampleFormat:bits===16?'s16p':'s32p',bitsPerRawSample:bits});
      const expected=naiveMono(exact,samples,bits===16).map(v=>bits===16?v:v<<8);
      expect(Array.from(frame.planes[0]!)).toEqual(expected);
    }
  });
  it('applies joint stereo and the cross-channel terms -1, -2 and -3 like a naive restatement',()=>{
    const samples=200,flags=1|0x10|0x1800|(10<<23);
    const w=(t:number)=>{let v=t*8;if(v>0)v+=(v+64)>>7;return v;};
    const terms=[{value:-1,delta:2,tA:20,tB:-10,a:500,b:-300},{value:-2,delta:1,tA:-15,tB:30,a:-200,b:800},{value:-3,delta:3,tA:40,tB:12,a:100,b:-50}];
    const coded=(x:number)=>{const l=wpLog2(Math.abs(x));return x<0?(-l)&0xffff:l;};
    const decSamples:number[]=[];for(let i=terms.length-1;i>=0;i--)decSamples.push(...le16(coded(terms[i]!.a)),...le16(coded(terms[i]!.b)));
    const weights:number[]=[];for(const term of [...terms].reverse())weights.push(term.tA&255,term.tB&255);
    const data=block(samples,flags,[[2,[...terms].reverse().map(term=>((term.value+5)&0x1f)|term.delta<<5)],[3,weights],[4,decSamples],[5,new Array(12).fill(0)],[10,zeroRun(samples*2)]]);
    const result=new WavpackDecoder().decode(data);
    expect(result.error,result.messages.join('; ')).toBeNull();
    // Naive restatement of the negative-term branches of wv_unpack_stereo with zero residuals.
    const st=terms.map(term=>({value:term.value,delta:term.delta,wA:w(term.tA),wB:w(term.tB),sA:wpExp2(coded(term.a)),sB:wpExp2(coded(term.b))}));
    const clip=(weight:number,delta:number,sample:number,input:number)=>sample===0||input===0?weight:Math.max(-1024,Math.min(1024,weight+(Math.sign(sample)===Math.sign(input)?delta:-delta)));
    const apply=(weight:number,x:number)=>Math.floor((weight*x+512)/1024);
    const left:number[]=[],right:number[]=[];
    for(let n=0;n<samples;n++){
      let L=0,R=0;
      for(const d of st){
        if(d.value===-1){const L2=L+apply(d.wA,d.sA);d.wA=clip(d.wA,d.delta,d.sA,L);L=L2;const R2=R+apply(d.wB,L2);d.wB=clip(d.wB,d.delta,L2,R);R=R2;d.sA=R;}
        else{let R2=R+apply(d.wB,d.sB);d.wB=clip(d.wB,d.delta,d.sB,R);R=R2;if(d.value===-3){R2=d.sA;d.sA=R;}const L2=L+apply(d.wA,R2);d.wA=clip(d.wA,d.delta,R2,L);L=L2;d.sB=L;}
      }
      R=R-Math.floor(L/2);L=L+R;
      left.push((L<<16)>>16);right.push((R<<16)>>16);
    }
    expect(Array.from(result.frame!.planes[0]!)).toEqual(left);
    expect(Array.from(result.frame!.planes[1]!)).toEqual(right);
  });
  it('reports DSD, unmodeled layouts and malformed packets as Native fails them',()=>{
    const ok=block(10,1|0x4|0x1800|(9<<23),[[2,[]],[3,[]],[4,[]],[5,[0,0,0,0,0,0]],[10,zeroRun(10)]]);
    expect(new WavpackDecoder().decode(ok).error).toBeNull();
    const dsd=Uint8Array.from(ok);dsd[27]=dsd[27]!|0x80;
    expect(new WavpackDecoder().decode(dsd).error).toBe('unsupported-dsd');
    // Nine channels without a mask: av_channel_layout_default gives an unspecified order.
    const nine=block(10,1|0x4|0x800|(9<<23),[[13,[9,0]],[2,[]],[3,[]],[4,[]],[5,[0,0,0,0,0,0]],[10,zeroRun(10)]]);
    expect(new WavpackDecoder().decode(nine).error).toBe('unsupported-layout');
    const zero=Uint8Array.from(ok);new DataView(zero.buffer).setUint32(20,0,true);
    expect(new WavpackDecoder().decode(zero)).toMatchObject({error:'invalid-data',messages:['Invalid number of samples: 0']});
    expect(new WavpackDecoder().decode(block(10,1|0x4|0x1800|(9<<23),[[2,[]],[3,[]],[4,[]],[10,zeroRun(10)]]))).toMatchObject({error:'invalid-data',messages:['No block with entropy info']});
    expect(new WavpackDecoder().decode(ok.subarray(0,32)).error).toBe('invalid-data');
    const short=Uint8Array.from(ok);new DataView(short.buffer).setUint32(4,5000,true);
    expect(new WavpackDecoder().decode(short).messages.at(-1)).toMatch(/Block 0 has invalid size/);
  });
});

describe('WavPack PCM conversions',()=>{
  const frame=(sampleFormat:'s16p'|'s32p'|'fltp',values:number[]):WavpackDecodedFrame=>{
    const plane=sampleFormat==='s16p'?Int16Array.from(values):sampleFormat==='s32p'?Int32Array.from(values):Float32Array.from(values);
    return {samples:values.length,sampleRate:44100,channels:1,channelMask:4n,sampleFormat,bitsPerRawSample:16,planes:[plane]};
  };
  it('matches naive restatements of the audioconvert.c conversions',()=>{
    const ints=[0,1,-1,127,-128,255,-256,32767,-32768,0x7fffff,-0x800000,0x7fffffff,-0x80000000,123456789,-987654321];
    const s32=frame('s32p',ints),s16=frame('s16p',ints.map(v=>(v<<16)>>16));
    const read=(bytes:Uint8Array,width:number,signed=true)=>Array.from({length:bytes.length/width},(_,i)=>{let v=0;for(let k=width-1;k>=0;k--)v=v*256+bytes[i*width+k]!;return signed&&v>=2**(width*8-1)?v-2**(width*8):v;});
    expect(read(wavpackFrameToPcm(s32,'pcm_s16le'),2)).toEqual(ints.map(v=>Math.floor(v/65536)));
    expect(read(wavpackFrameToPcm(s32,'pcm_u8'),1,false)).toEqual(ints.map(v=>Math.floor(v/2**24)+128));
    expect(read(wavpackFrameToPcm(s32,'pcm_s24le'),3)).toEqual(ints.map(v=>Math.floor(v/256)));
    expect(read(wavpackFrameToPcm(s16,'pcm_s32le'),4)).toEqual(s16.planes[0]!.length?Array.from(s16.planes[0]!,v=>v*65536):[]);
    expect(read(wavpackFrameToPcm(s16,'pcm_u8'),1,false)).toEqual(Array.from(s16.planes[0]!,v=>Math.floor(v/256)+128));
    const f32=(bytes:Uint8Array)=>Array.from(new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length)));
    expect(f32(wavpackFrameToPcm(s16,'pcm_f32le'))).toEqual(Array.from(s16.planes[0]!,v=>v/32768));
    expect(f32(wavpackFrameToPcm(s32,'pcm_f32le'))).toEqual(ints.map(v=>Math.fround(v)/2**31));
    // fltp -> s32 (llrintf, ties to even, av_clipl_int32) and -> u8 (the long sum narrowed to int before av_clip_uint8).
    const floats=[0,0.5/2**31,1.5/2**31,2.5/2**31,-0.5/2**31,0.999,-1,1,2,-3,Infinity,-Infinity,NaN,1e10];
    const even=(x:number)=>{const r=Math.round(x);return Math.abs(x-Math.trunc(x))===0.5?(Math.trunc(x)%2===0?Math.trunc(x):Math.trunc(x)+Math.sign(x)):r;};
    expect(read(wavpackFrameToPcm(frame('fltp',floats),'pcm_s32le'),4)).toEqual(floats.map(f=>{const x=Math.fround(Math.fround(f)*2**31);if(Number.isNaN(x))return 0;return Math.max(-(2**31),Math.min(2**31-1,even(x)))+0;}));
    const u8=read(wavpackFrameToPcm(frame('fltp',floats),'pcm_u8'),1,false);
    expect(u8.slice(0,10)).toEqual(floats.slice(0,10).map(f=>Math.max(0,Math.min(255,even(Math.fround(Math.fround(f)*128))+128))));
    // +inf saturates lrintf to INT64_MAX: + 0x80 wraps, the int narrowing keeps 0x7f; -inf keeps 0x80; NaN converts to 0.
    expect(u8.slice(10,13)).toEqual([127,128,128]);
    // 1e10 * 128 fits a long: 1280000000128 narrowed to int is 99745920, clipped to 255 (Native writes 0xff too).
    expect(u8[13]).toBe(255);
  });
});

describe('WavPack container',()=>{
  it('writes the ff_ape_write_tag layout and reads APE tags back like ff_ape_parse_tag',async()=>{
    const tag=apeTag([['Title','Hello'],['badékey','x'],['Artist','']])!;
    // Naive restatement: header, items (len, flags, key NUL, value), footer.
    const items=[...[5,0,0,0,0,0,0,0],...Array.from('Title\0',c=>c.charCodeAt(0)),...Array.from('Hello',c=>c.charCodeAt(0)),...[0,0,0,0,0,0,0,0],...Array.from('Artist\0',c=>c.charCodeAt(0))];
    const frameOf=(flags:number)=>{const b=new Uint8Array(32),v=new DataView(b.buffer);b.set(Array.from('APETAGEX',c=>c.charCodeAt(0)));v.setUint32(8,2000,true);v.setUint32(12,items.length+32,true);v.setUint32(16,2,true);v.setUint32(20,flags>>>0,true);return Array.from(b);};
    expect(Array.from(tag)).toEqual([...frameOf(0xa0000000),...items,...frameOf(0x80000000)]);
    expect(apeTag([])).toBeNull();
    const stream=synthesizeWavpack({seed:3,blocks:3,samples:100,layout:'stereo',bits:16});
    // Duplicate keys replace case-insensitively (av_dict_set moves the last entry into the freed slot); values end at their first NUL.
    const extra=apeTag([['Title','One'],['Album','A\u0000B'],['TITLE','Two']])!;
    const demux=await openWvDemux(memory(Uint8Array.from([...stream,...extra])),{maxReadBytes:64,maxPacketBytes:1<<20});
    expect(demux.metadata.entries).toEqual([{key:'Album',value:'A'},{key:'TITLE',value:'Two'}]);
    const packets:bigint[]=[];const iterator=demux.packets();
    for(;;){const step=await iterator.next();if(step.done){expect(step.value).toEqual({kind:'eof'});break;}packets.push(step.value.pts);}
    expect(packets).toEqual([0n,100n,200n]);
    expect(demux.stream).toMatchObject({sampleRate:44100,channels:2,channelMask:3,bitsPerCodedSample:16,totalSamples:300,version:0x410});
  });
  it('patches the total sample count and appends the tag in muxWv, and reformats Matroska blocks like mkv_reformat_wavpack',async()=>{
    const one=block(100,1|0x1800|(9<<23),[[10,[1,2,3,4]]],0),two=block(50,1|0x1800|(9<<23),[[10,[5,6]]],100);
    new DataView(one.buffer).setUint32(12,0xffffffff,true);
    const chunks:Uint8Array[]=[];let committed=false;
    const writer:WriteHandle={async write(chunk){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(){}};
    await muxWv(writer,async function*(){yield one;yield two;},{maxWriteBytes:10,metadata:[['encoder','X']]});
    const written=Uint8Array.from(chunks.flatMap(chunk=>Array.from(chunk)));
    expect(committed).toBe(true);
    expect(new DataView(written.buffer).getUint32(12,true)).toBe(150);
    expect(written.subarray(one.length,one.length+two.length)).toEqual(two);
    expect(written.subarray(one.length+two.length)).toEqual(apeTag([['encoder','X']]));
    // Single-block packet: samples, flags, crc, body. Multi-block: samples only on the initial block, sizes on every block.
    const naive=(packet:Uint8Array)=>{
      const out:number[]=[];let at=0;
      while(packet.length-at>=32){const v=new DataView(packet.buffer,packet.byteOffset+at),size=v.getUint32(4,true)-24,flags=v.getUint32(24,true),initial=(flags&0x800)!==0,final=(flags&0x1000)!==0;
        const word=(x:number)=>out.push(x&255,x>>>8&255,x>>>16&255,x>>>24&255);
        if(initial)word(v.getUint32(20,true));word(flags);word(v.getUint32(28,true));if(!(initial&&final))word(size);
        out.push(...packet.subarray(at+32,at+32+size));at+=32+size;}
      return out;
    };
    expect(Array.from(matroskaWavpackBlock(one)!)).toEqual(naive(one));
    const multi=synthesizeWavpack({seed:9,blocks:1,samples:64,layout:{blocks:['stereo','mono','stereo'],mask:0x37},bits:16});
    expect(Array.from(matroskaWavpackBlock(multi)!)).toEqual(naive(multi));
    expect(matroskaWavpackBlock(multi.subarray(0,multi.length-3))).toBeNull();
  });
});

describe('WavPack command planning',()=>{
  const plan=(argv:string)=>planWavpackCommand(parseArgv(argv.split(' ')));
  it('selects the output from -f or the extension and refuses unported requests',()=>{
    expect(plan('-i /a.wv /b.wav')).toMatchObject({format:'wav',codec:'pcm_s16le'});
    expect(plan('-f wv -i /a.wv -c:a pcm_f32le /b.wav')).toMatchObject({format:'wav',codec:'pcm_f32le'});
    expect(plan('-i /a.wv -c copy /b.wv')).toMatchObject({format:'wv',codec:'copy'});
    expect(plan('-i /a.wv -c copy -bitexact /b.mkv')).toMatchObject({format:'matroska',codec:'copy',bitexact:true});
    expect(plan('-i /a.wv -f framemd5 /b')).toMatchObject({format:'framemd5',codec:'pcm_s16le'});
    expect(plan('-i /a.wv -f s24le /b')).toMatchObject({format:'s24le',codec:'pcm_s24le'});
    for(const [argv,pattern] of [
      ['-i /a.wv /b.wv',/wavpack encoder/],['-i /a.wv -c copy /b.mkv',/bitexact/],['-i /a.wv -c copy /b.wav',/stream copy/],['-i /a.wv /b.flac',/requires -f/],
      ['-i /a.wv -ac 1 /b.wav',/conversion/],['-f ac3 -i /a.wv /b.wav',/input format/],['-c:a alac -i /a.wv /b.wav',/decoder/],['-i /a.wv /a.wv',/differ/],
      ['-i /a.wv -f s16le -c:a pcm_s32le /b',/must match/],['-y -i /a.wv -c copy -f mp4 /b.mp4',/output format/],['-i /a.wv -i /c.wv /b.wav',/one input/],
    ] as const)expect(()=>plan(argv),argv).toThrow(pattern);
  });
});
