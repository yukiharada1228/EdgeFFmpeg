// Synthetic DV frames written from the IEC 61834 / SMPTE 314M layout (independent of the port's demuxer and decoder):
// DIF sequences of 150 blocks (header, two subcode, three VAUX, nine audio blocks each followed by fifteen video blocks),
// the VAUX source (0x60) and source control (0x61) packs, the AAUX source pack (0x50), and video blocks whose DCT blocks
// carry a DC value and the end-of-block code 0110.
import type {DvProfile} from '@edge-ffmpeg/avcodec';

export interface SyntheticAudio {readonly smpls:number;readonly freq:number;readonly quant:number;readonly stype:number;
 /** Writes the audio data bytes of audio block k (0..8) of DIF segment `seq` of channel `chan` (72 bytes after the pack). */
 readonly fill?:(chan:number,seq:number,k:number,data:Uint8Array)=>void}
export interface SyntheticFrame {
 readonly dc:(chan:number,seq:number,videoBlock:number,block:number)=>number;
 readonly dctMode?:(chan:number,seq:number,videoBlock:number,block:number)=>number;
 readonly aspect?:number;readonly apt?:number;
 readonly audio?:SyntheticAudio|null;
 /** Raw bits of the whole video DIF block (overrides dc/dctMode), 76 bytes after the 4-byte header. */
 readonly videoPayload?:(chan:number,seq:number,videoBlock:number)=>Uint8Array|null;
}

/** MSB-first bit writer. */
export class BitString {
 readonly bytes:Uint8Array;pos=0;
 constructor(size:number){this.bytes=new Uint8Array(size);}
 put(n:number,value:number):void{for(let i=n-1;i>=0;i--){if((value>>>i)&1)this.bytes[this.pos>>3]=this.bytes[this.pos>>3]!|(0x80>>(this.pos&7));this.pos++;}}
}

export function syntheticFrame(p:DvProfile,options:SyntheticFrame):Uint8Array{
 const frame=new Uint8Array(p.frameSize);
 const blockSizes=p.bpm===8?[80,80,80,80,80,80,64,64]:[112,112,112,112,80,80];
 for(let chan=0;chan<p.nDifchan;chan++)for(let seq=0;seq<p.difsegSize;seq++){
  const base=(chan*p.difsegSize+seq)*12000;
  // Header block: SCT 0, the dsf bit and APT.
  frame.set([0x1f,(seq<<4)|0x07|(chan<<3&0x08),0x00,0x3f|(p.dsf<<7),(options.apt??0)&7,0x78,0x78,0x78],base);
  for(let i=8;i<80;i++)frame[base+i]=0xff;
  // Subcode (SCT 1) and VAUX (SCT 2) blocks.
  for(let b=1;b<3;b++){frame.set([0x3f,(seq<<4)|0x07,b-1],base+b*80);for(let i=3;i<80;i++)frame[base+b*80+i]=0xff;}
  for(let b=3;b<6;b++){frame.set([0x56,(seq<<4)|0x07,b-3],base+b*80);for(let i=3;i<80;i++)frame[base+b*80+i]=0xff;}
  // VAUX source pack at block 5 byte 48 (stype, the 50/60 flag) and source control pack at byte 53.
  frame.set([0x60,0xff,0xff,(p.videoStype&0x1f)|(p.dsf<<5),0xff],base+5*80+48);
  frame.set([0x61,0xff,0xc8|(options.aspect??0),0xfc,0xff],base+5*80+53);
  for(let k=0;k<9;k++){
   const at=base+(6+16*k)*80;
   frame.set([0x76,(seq<<4)|0x07,k],at);
   frame.fill(0xff,at+3,at+8);
   const audio=options.audio;
   // The AAUX source pack on audio block 3 of even segments and block 0 of odd ones (dv_extract_pack's positions).
   if(audio&&(seq&1?k===0:k===3))frame.set([0x50,0xc0|audio.smpls,0xff,audio.stype,0x80|(audio.freq<<3)|audio.quant],at+3);
   const data=frame.subarray(at+8,at+80);
   if(audio?.fill)audio.fill(chan,seq,k,data);
   for(let v=0;v<15;v++){
    const blockIndex=k*15+v,vat=at+(1+v)*80;
    frame.set([0x90,(seq<<4)|0x07,blockIndex],vat);
    frame[vat+3]=0x00;
    const payload=options.videoPayload?.(chan,seq,blockIndex)??null;
    if(payload){frame.set(payload.subarray(0,76),vat+4);continue;}
    let bit=(vat+4)*8;
    const put=(n:number,value:number)=>{for(let i=n-1;i>=0;i--){if((value>>>i)&1)frame[bit>>3]=frame[bit>>3]!|(0x80>>(bit&7));bit++;}};
    for(let j=0;j<p.bpm;j++){
     const start=bit;
     put(9,options.dc(chan,seq,blockIndex,j)&0x1ff);put(1,options.dctMode?.(chan,seq,blockIndex,j)??0);put(2,0);
     put(4,0b0110);
     bit=start+blockSizes[j]!;
    }
   }
  }
 }
 return frame;
}
