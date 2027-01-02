// Byte-level rewrites of Native-encoded DV files for the differential tests: every rewrite keeps a valid DIF structure so
// that the pinned Native reference decodes the result as the oracle.
import {dvFrameProfile,dvWorkChunks} from '@edge-ffmpeg/avcodec';

function frames(data:Uint8Array):{size:number;count:number}{
 const profile=dvFrameProfile(null,data,data.length);
 if(!profile)throw new Error('not a DV file');
 return {size:profile.frameSize,count:Math.floor(data.length/profile.frameSize)};
}
/** `count` frames starting at byte `offset`. */
export function dvFrameAt(data:Uint8Array,offset:number,count:number):Uint8Array{
 const {size}=frames(data.subarray(offset));
 return data.slice(offset,offset+size*count);
}
/** DIF sequences of a frame: 12000 bytes each (150 blocks). */
const sequences=(size:number)=>size/12000;
/** Every pack of type `type` in the VAUX (blocks 3-5) or AAUX (audio blocks) areas of frame `frame`, as byte offsets. */
function packOffsets(data:Uint8Array,start:number,size:number,type:number):number[]{
 const out:number[]=[];
 for(let s=0;s<sequences(size);s++){
  const base=start+s*12000;
  for(let block=3;block<6;block++)for(let pack=0;pack<15;pack++){const at=base+block*80+3+pack*5;if(data[at]===type)out.push(at);}
  // Audio blocks: block 6 + 16 * k (k = 0..8), the pack is at byte 3.
  for(let k=0;k<9;k++){const at=base+(6+16*k)*80+3;if(data[at]===type)out.push(at);}
 }
 return out;
}
/** Sets the aspect field (PC2 low 3 bits) of every VAUX source control pack (0x61). */
export function dvSetAspect(data:Uint8Array,value:number):Uint8Array{
 const out=data.slice(),{size,count}=frames(data);
 for(let f=0;f<count;f++)for(const at of packOffsets(out,f*size,size,0x61))out[at+2]=(out[at+2]!&~7)|value;
 return out;
}
/** Removes the AAUX source pack (0x50) of the listed frames (the pack header becomes 0xff). */
export function dvStripAudioSource(data:Uint8Array,which:readonly number[]):Uint8Array{
 const out=data.slice(),{size}=frames(data);
 for(const f of which)for(const at of packOffsets(out,f*size,size,0x50))out[at]=0xff;
 return out;
}
/** Marks the audio as 12-bit nonlinear (AAUX source pack quantization 1); the samples are reinterpreted as 12-bit words. */
export function dvToTwelveBitAudio(data:Uint8Array):Uint8Array{
 const out=data.slice(),{size,count}=frames(data);
 for(let f=0;f<count;f++)for(const at of packOffsets(out,f*size,size,0x50))out[at+4]=(out[at+4]!&~7)|1;
 return out;
}
/**
 * Sets the STA nibble (byte 3 high bits) of the listed video DIF blocks: [frame, video block index in the frame, STA], or
 * `override` for every listed block.
 */
export function dvSetStaNibble(data:Uint8Array,blocks:readonly (readonly [number,number,number])[],override?:number):Uint8Array{
 const out=data.slice(),{size}=frames(data);
 for(const [f,index,sta] of blocks){
  let seen=-1;
  for(let at=f*size;at<(f+1)*size;at+=80)if(out[at]!>>5===4&&++seen===index){out[at+3]=((override??sta)<<4)|(out[at+3]!&0x0f);break;}
 }
 return out;
}
/** Sets the sample rate field (AAUX source pack SMP: 0 48 kHz, 1 44.1 kHz, 2 32 kHz) of every audio source pack. */
export function dvSetAudioFrequency(data:Uint8Array,freq:number):Uint8Array{
 const out=data.slice(),{size,count}=frames(data);
 for(let f=0;f<count;f++)for(const at of packOffsets(out,f*size,size,0x50))out[at+4]=(out[at+4]!&~0x38)|(freq<<3);
 return out;
}
/** Sets the DCT mode bit of block 0 of every 1080-line macroblock on the last row (mb_y 134): DV100 field mode there. */
export function dvSetDctModeLastRow(data:Uint8Array):Uint8Array{
 const out=data.slice(),profile=dvFrameProfile(null,data,data.length)!,{size,count}=frames(data);
 for(let f=0;f<count;f++)for(const chunk of dvWorkChunks(profile))for(let m=0;m<5;m++)if(chunk.mbCoordinates[m]!>>8===134){
  const at=f*size+(chunk.bufOffset+m)*80+5;
  out[at]=out[at]!|0x40;
 }
 return out;
}
