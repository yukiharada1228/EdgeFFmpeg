// Synthesizes WAV files carrying WMA v1/v2 bitstreams with the syntax the Native wmav1/wmav2 encoder never writes
// (LSP exponents, the bit reservoir's superframes, variable block lengths, reused short-block exponents, coefficient
// escapes, omitted EOBs, ms-stereo with an uncoded mid channel). The content is random but syntactically valid for
// libavcodec/wmadec.c, so the pinned Native decoder is the oracle for every sample. Stream parameters (block sizes,
// bands, noise coding, coefficient tables) are taken from an opened WmaDecoder; the Huffman codes are the upstream
// tables. Optional faults inject the decoder's error paths.
import {WmaDecoder} from '@edge-ffmpeg/avcodec';
import {aacScalefactorBits,aacScalefactorCode,coefVlcs,hgainHufftab} from '../../packages/avcodec/src/wma/tables.js';

export interface WmaSynthOptions {
 readonly seed:number;readonly version:1|2;readonly sampleRate:number;readonly channels:1|2;
 /** WAVEFORMATEX average bytes per second times eight. */
 readonly bitRate:number;readonly blockAlign:number;
 /** extradata flags2: 1 exp VLC, 2 bit reservoir, 4 variable block length, bits 3-4 extra block sizes. */
 readonly flags2:number;
 readonly frames:number;
 /** Coefficient events per coded channel and block (upper bound). */
 readonly density?:number;
 /**
  * Fraction of the nominal frame size (bit_rate * frame_len / sample_rate bits) the coefficients of a frame fill, so
  * that the WAV packet timestamps (derived from the bit rate) track the decoded samples as in real streams. Default 0.8.
  */
 readonly fill?:number;
 /** Replace the superframe header of packet `at` with a frame count of zero while a frame is pending. */
 readonly zeroFramesAt?:number;
 /** Truncate the data chunk by this many bytes. */
 readonly truncate?:number;
 /** Use a nonzero first bit_offset (junk bits before the first frame of the stream). */
 readonly leadingJunk?:boolean;
 /** extradata length (default 4 for v1, 6 for v2); flags2 stays in the two bytes at [2] (v1) or [4] (v2). */
 readonly extradataBytes?:number;
}

class Rng {
 private s:number;
 constructor(seed:number){this.s=(seed*2654435761+1)>>>0||1;}
 next():number{let x=this.s;x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;this.s=x;return x/4294967296;}
 int(n:number):number{return Math.floor(this.next()*n);}
 chance(p:number):boolean{return this.next()<p;}
}
/** MSB-first bit string. */
class Bits {
 readonly bits:number[]=[];
 put(value:number,n:number){for(let i=n-1;i>=0;i--)this.bits.push(Math.floor(value/2**i)%2);}
 get length(){return this.bits.length;}
}
function canonical(lengths:readonly number[]):number[]{
 const codes:number[]=[];let code=0;
 for(const len of lengths){codes.push(code/2**(32-len));code+=2**(32-len);}
 return codes;
}

export function synthesizeWma(options:WmaSynthOptions):Uint8Array{
 const {version,sampleRate,channels,bitRate,blockAlign,flags2,frames}=options,rng=new Rng(options.seed),density=options.density??100000,fill=options.fill??0.8;
 const extradata=new Uint8Array(options.extradataBytes??(version===1?4:6)),at=version===1?2:4;
 if(extradata.length>=at+2){extradata[at]=flags2&255;extradata[at+1]=flags2>>8;}
 const decoder=new WmaDecoder({version,sampleRate,channels,bitRate,blockAlign,extradata});
 const {frameLenBits,nbBlockSizes,useExpVlc,useNoiseCoding,useBitReservoir,useVariableBlockLen,byteOffsetBits,coefsStart,coefsEnd,exponentHighSizes,exponentHighBands,exponentBands}=decoder;
 const frameLen=1<<frameLenBits,coefPair=[coefVlcs[decoder.coefTableIndex*2]!,coefVlcs[decoder.coefTableIndex*2+1]!];
 const runs=coefPair.map(spec=>{const run:number[]=[0,0];let k=0;while(run.length<spec.n){const l=spec.levels[k++]!;for(let j=0;j<l&&run.length<spec.n;j++)run.push(j);}return run;});
 const hgainLens:number[]=[],hgainSyms:number[]=[];for(let i=0;i<37;i++){hgainSyms.push(hgainHufftab[2*i]!-18);hgainLens.push(hgainHufftab[2*i+1]!);}
 const hgainCodes=canonical(hgainLens);
 const sizeBits=useVariableBlockLen?31-Math.clz32(nbBlockSizes-1)+1:0;
 // Block length plan across frames (log2 sizes), each frame tiled exactly.
 const plan:number[][]=[];
 for(let f=0;f<frames;f++){
  const blocks:number[]=[];let pos=0;
  while(pos<frameLen){
   let bits=frameLenBits;
   if(useVariableBlockLen){const choices:number[]=[];for(let v=0;v<nbBlockSizes;v++){const b=frameLenBits-v;if(pos+(1<<b)<=frameLen)choices.push(b);}bits=choices[rng.int(choices.length)]!;}
   blocks.push(bits);pos+=1<<bits;
  }
  plan.push(blocks);
 }
 const flat=plan.flat();let blockIndex=0,reset=true;
 const initialized=[false,false];
 /** One frame's bits; `phase` is its start position mod 8 in the decoder's bit coordinates (v1 stereo aligns). */
 function frame(phase:number,resetLengths:boolean):Bits{
  const out=new Bits();
  let pos=0;
  while(pos<frameLen){
   const bits=flat[blockIndex]!,next=flat[blockIndex+1]??frameLenBits,blockLen=1<<bits,bsize=frameLenBits-bits;
   if(useVariableBlockLen){
    if(resetLengths){out.put(rng.int(nbBlockSizes),sizeBits);out.put(frameLenBits-bits,sizeBits);resetLengths=false;}
    out.put(frameLenBits-next,sizeBits);
   }
   const msStereo=channels===2&&rng.chance(0.5);
   if(channels===2)out.put(msStereo?1:0,1);
   const coded=Array.from({length:channels},()=>rng.chance(0.9)?1:0);
   if(channels===2&&msStereo&&rng.chance(0.15)){coded[0]=0;coded[1]=1;}
   for(const c of coded)out.put(c,1);
   if(coded.some(Boolean)){
    let gain=1;
    if(rng.chance(0.03)){out.put(127,7);gain+=127;}
    const part=19+rng.int(50);out.put(part,7);gain+=part;
    const nbCoefs=coded.map(()=>coefsEnd[bsize]!-coefsStart);
    if(useNoiseCoding){
     const highCoded=coded.map(()=>[] as number[]);
     for(let ch=0;ch<channels;ch++)if(coded[ch])for(let i=0;i<exponentHighSizes[bsize]!;i++){const bit=rng.chance(0.5)?1:0;highCoded[ch]!.push(bit);out.put(bit,1);if(bit)nbCoefs[ch]=nbCoefs[ch]!-exponentHighBands[bsize]![i]!;}
     for(let ch=0;ch<channels;ch++)if(coded[ch]){
      let first=true;
      for(let i=0;i<exponentHighSizes[bsize]!;i++)if(highCoded[ch]![i]){
       if(first){out.put(rng.int(128),7);first=false;}
       else{const k=rng.int(37);out.put(hgainCodes[k]!,hgainLens[k]!);}
      }
     }
    }
    const fresh=bits===frameLenBits||coded.some((c,ch)=>c&&!initialized[ch])||rng.chance(0.5);
    if(bits!==frameLenBits)out.put(fresh?1:0,1);
    if(fresh)for(let ch=0;ch<channels;ch++)if(coded[ch]){
     initialized[ch]=true;
     if(!useExpVlc){for(let i=0;i<10;i++)out.put(rng.int(i===0||i>=8?8:16),i===0||i>=8?3:4);}
     else{
      const row=exponentBands[bsize]!;let ptr=0,q=0,last:number;
      const advance=()=>{let n=row[ptr++]!;let count=n&3?n&3:4;for(;;){q+=count;if((n-=4)<=0)break;count=4;}};
      if(version===1){last=10+rng.int(32);out.put(last-10,5);advance();}else last=36;
      while(q<blockLen){
       let delta=rng.int(13)-6;
       if(last+delta< -60||last+delta>95)delta=0;
       last+=delta;const code=delta+60;out.put(aacScalefactorCode[code]!,aacScalefactorBits[code]!);advance();
      }
     }
    }
    for(let ch=0;ch<channels;ch++){
     if(coded[ch]){
      const t=ch===1&&msStereo?1:0,spec=coefPair[t]!,run=runs[t]!,num=nbCoefs[ch]!,levelBits=gain<15?13:gain<32?12:gain<40?11:gain<45?10:9;
      let offset=0,events=rng.int(density+1);
      const channelStart=out.length,budget=bitRate*frameLen/sampleRate*(blockLen/frameLen)/channels*fill*(0.8+0.4*rng.next());
      for(;offset<num;offset++){
       if(events--<=0||out.length-channelStart>=budget){
        if(rng.chance(0.8)){out.put(spec.huffcodes[1]!,spec.huffbits[1]!);break;}
        // EOB omitted: an escape whose run reaches the last coefficient ends the loop on the count.
        out.put(spec.huffcodes[0]!,spec.huffbits[0]!);out.put(rng.int(4),levelBits);out.put(num-1-offset,frameLenBits);out.put(rng.int(2),1);
        break;
       }
       if(rng.chance(0.06)){
        const skip=Math.min(num-1-offset,rng.int(6));
        out.put(spec.huffcodes[0]!,spec.huffbits[0]!);out.put(rng.int(1<<Math.min(levelBits,6)),levelBits);out.put(skip,frameLenBits);out.put(rng.int(2),1);offset+=skip;continue;
       }
       let k=2+rng.int(Math.min(spec.n-2,80));
       for(let tries=0;run[k]!>num-1-offset&&tries<20;tries++)k=2+rng.int(Math.min(spec.n-2,12));
       if(run[k]!>num-1-offset){out.put(spec.huffcodes[1]!,spec.huffbits[1]!);break;}
       out.put(spec.huffcodes[k]!,spec.huffbits[k]!);out.put(rng.int(2),1);offset+=run[k]!;
      }
     }
     if(version===1&&channels>=2)while((phase+out.length)%8)out.put(rng.int(2),1);
    }
   }
   pos+=blockLen;blockIndex++;
  }
  return out;
 }
 // Packing.
 const packets:Uint8Array[]=[],total=blockAlign*8;
 if(!useBitReservoir){
  for(let f=0;f<frames;f++){
   const bits=frame(0,reset);reset=false;
   if(bits.length>total)throw new Error(`synthesized frame of ${bits.length} bits exceeds block_align`);
   while(bits.length<total)bits.put(rng.int(2),1);
   packets.push(pack(bits.bits));
  }
 }else{
  let pending:number[]|null=null,made=0,packetIndex=0;
  const headerBits=8+byteOffsetBits+3,maxOffset=2**(byteOffsetBits+3)-1;
  while(made<frames||pending){
   const body:number[]=[];const bitOffset=pending?pending.length:options.leadingJunk&&packetIndex===0?5:0;
   if(bitOffset>maxOffset||headerBits+bitOffset>total)throw new Error('synthesized frame remainder exceeds bit_offset range');
   if(pending)body.push(...pending);else for(let i=0;i<bitOffset;i++)body.push(rng.int(2));
   let complete=pending?1:0;pending=null;
   let resetLengths=true;
   while(made<frames){
    const start=headerBits+body.length;
    if(start>=total)break;
    const bits=frame(start&7,resetLengths).bits;
    if(bits.length>total-headerBits)throw new Error(`synthesized frame of ${bits.length} bits exceeds a superframe payload`);
    if(start+bits.length<=total){body.push(...bits);complete++;made++;resetLengths=false;continue;}
    const room=total-start;
    body.push(...bits.slice(0,room));pending=bits.slice(room);made++;
    break;
   }
   while(headerBits+body.length<total)body.push(rng.int(2));
   const hadPending=packetIndex>0&&bitOffset>0;
   // nb_frames = field - (last_superframe_len <= 0): the frames decoded here, counting the pending one.
   let field=hadPending?complete:complete+1;
   if(options.zeroFramesAt===packetIndex&&hadPending)field=0;
   if(field>15)throw new Error('too many frames in one superframe');
   const header=new Bits();header.put(packetIndex&15,4);header.put(field,4);header.put(bitOffset,byteOffsetBits+3);
   packets.push(pack([...header.bits,...body].slice(0,total)));
   packetIndex++;
  }
 }
 let data=concat(packets);
 if(options.truncate)data=data.subarray(0,data.length-options.truncate);
 return wav(version,channels,sampleRate,bitRate,blockAlign,extradata,data);
}

function pack(bits:readonly number[]):Uint8Array{
 const out=new Uint8Array(Math.ceil(bits.length/8));
 bits.forEach((bit,i)=>{if(bit)out[i>>3]=out[i>>3]!|(0x80>>(i&7));});
 return out;
}
function concat(parts:readonly Uint8Array[]):Uint8Array{
 const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;
 for(const part of parts){out.set(part,at);at+=part.length;}
 return out;
}
/** RIFF/WAVE with a WAVEFORMATEX (cbSize extradata, padded to an even chunk) fmt chunk and the data chunk. */
export function wav(version:1|2,channels:number,sampleRate:number,bitRate:number,blockAlign:number,extradata:Uint8Array,data:Uint8Array):Uint8Array{
 const fmtSize=18+extradata.length,fmtPad=fmtSize&1,size=12+8+fmtSize+fmtPad+8+data.length+(data.length&1),out=new Uint8Array(size),view=new DataView(out.buffer);
 const text=(s:string,at:number)=>{for(let i=0;i<4;i++)out[at+i]=s.charCodeAt(i);};
 text('RIFF',0);view.setUint32(4,size-8,true);text('WAVE',8);text('fmt ',12);view.setUint32(16,fmtSize,true);
 view.setUint16(20,version===1?0x160:0x161,true);view.setUint16(22,channels,true);view.setUint32(24,sampleRate,true);view.setUint32(28,Math.round(bitRate/8),true);
 view.setUint16(32,blockAlign,true);view.setUint16(34,16,true);view.setUint16(36,extradata.length,true);out.set(extradata,38);
 const dataAt=20+fmtSize+fmtPad;text('data',dataAt);view.setUint32(dataAt+4,data.length,true);out.set(data,dataAt+8);
 return out;
}
