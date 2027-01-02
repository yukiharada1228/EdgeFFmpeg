// Stream edits for the MPEG-4 Part 2 decoder tests: user data rewrites, not-coded VOPs and DivX-style packed B-frames in
// AVI, applied to streams the pinned Native encoder (or the port's own) produced.

/** Replaces every "Lavc63.1.102" user data string with `replacement` (any length; the VOL is byte aligned around it). */
export function replaceUserData(stream:Uint8Array,replacement:Uint8Array):Uint8Array{
 const needle=new TextEncoder().encode('Lavc63.1.102'),parts:Uint8Array[]=[];let last=0,found=0;
 for(let i=0;i+needle.length<=stream.length;i++){
  if(needle.every((byte,k)=>stream[i+k]===byte)){parts.push(stream.subarray(last,i),replacement);last=i+needle.length;i+=needle.length-1;found++;}
 }
 if(!found)throw new Error('no Lavc user data in the stream');
 parts.push(stream.subarray(last));
 return concat(parts);
}
export function concat(parts:readonly Uint8Array[]):Uint8Array{
 const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;
 for(const part of parts){out.set(part,at);at+=part.length;}
 return out;
}
const vopStarts=(data:Uint8Array)=>{const starts:number[]=[];for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1&&data[i+3]===0xb6)starts.push(i);return starts;};
/** The vop_coding_type of the first VOP in a chunk (0 I, 1 P, 2 B). */
export function vopType(data:Uint8Array):number{const at=vopStarts(data)[0];if(at===undefined)throw new Error('no VOP');return data[at+4]!>>6;}

/**
 * Turns the VOPs at the given decode-order positions into not-coded VOPs: the header bits up to vop_coded are kept
 * (type, modulo_time_base, markers, vop_time_increment of `timeIncrementBits` bits), vop_coded is cleared and MPEG-4
 * stuffing ends the VOP.
 */
export function notCodedVops(stream:Uint8Array,timeIncrementBits:number,positions:readonly number[]):Uint8Array{
 const starts=vopStarts(stream),parts:Uint8Array[]=[];let last=0;
 for(const [n,start] of starts.entries()){
  if(!positions.includes(n))continue;
  let bits='';for(let k=start+4;k<Math.min(stream.length,start+16);k++)bits+=stream[k]!.toString(2).padStart(8,'0');
  let p=2;while(bits[p]==='1')p++;
  p+=1+1+timeIncrementBits+1;
  let head=bits.slice(0,p)+'0';
  head+='0'+'1'.repeat((8-(head.length+1)%8)%8);
  let next=stream.length;
  for(let k=start+4;k+2<stream.length;k++)if(stream[k]===0&&stream[k+1]===0&&stream[k+2]===1){next=k;break;}
  const header=new Uint8Array(head.length/8);for(let k=0;k<header.length;k++)header[k]=parseInt(head.slice(8*k,8*k+8),2);
  parts.push(stream.subarray(last,start+4),header);last=next;
 }
 parts.push(stream.subarray(last));
 return concat(parts);
}

interface RiffChunk {readonly id:string;readonly data:Uint8Array}
const u32=(data:Uint8Array,at:number)=>(data[at]!|data[at+1]!<<8|data[at+2]!<<16|data[at+3]!<<24)>>>0;
const le32=(value:number)=>Uint8Array.of(value&255,(value>>8)&255,(value>>16)&255,(value>>>24)&255);
const ascii=(text:string)=>new TextEncoder().encode(text);
/** The 00dc chunks of an AVI's movi list, and the file around them. */
function aviChunks(avi:Uint8Array):{readonly before:Uint8Array;readonly chunks:RiffChunk[]}{
 let at=12;
 for(;;){
  if(at+12>avi.length)throw new Error('no movi list');
  const id=String.fromCharCode(...avi.subarray(at,at+4)),size=u32(avi,at+4);
  if(id==='LIST'&&String.fromCharCode(...avi.subarray(at+8,at+12))==='movi'){
   const chunks:RiffChunk[]=[],end=at+8+size;let p=at+12;
   while(p<end){const cid=String.fromCharCode(...avi.subarray(p,p+4)),length=u32(avi,p+4);chunks.push({id:cid,data:avi.subarray(p+8,p+8+length)});p+=8+length+(length&1);}
   return {before:avi.subarray(12,at),chunks};
  }
  at+=8+size+(size&1);
 }
}
/** Rebuilds an AVI with new chunk payloads (same count): the header lists are kept, movi and idx1 rewritten. */
function rebuildAvi(before:Uint8Array,chunks:readonly RiffChunk[]):Uint8Array{
 const body:Uint8Array[]=[ascii('movi')],index:Uint8Array[]=[];let offset=4;
 for(const chunk of chunks){
  const pad=chunk.data.length&1?Uint8Array.of(0):new Uint8Array(0),key=chunk.id==='00dc'&&vopType(chunk.data)===0?0x10:0;
  index.push(ascii(chunk.id),le32(key),le32(offset),le32(chunk.data.length));
  body.push(ascii(chunk.id),le32(chunk.data.length),chunk.data,pad);offset+=8+chunk.data.length+pad.length;
 }
 const movi=concat(body),idx=concat(index);
 const riff=concat([before,ascii('LIST'),le32(movi.length),movi,ascii('idx1'),le32(idx.length),idx]);
 return concat([ascii('RIFF'),le32(riff.length+4),ascii('AVI '),riff]);
}

/**
 * DivX 5 packed B-frames from an unpacked AVI: every P-VOP chunk followed by a B-VOP chunk becomes one chunk holding both,
 * followed by a not-coded P-VOP placeholder chunk; the "Lavc" user data becomes `userData` (the DivX ...p build string).
 */
export function packAviBFrames(avi:Uint8Array,userData='DivX503b1393p'):Uint8Array{
 const {before,chunks}=aviChunks(avi);
 const frames=chunks.map(chunk=>chunk.data);
 frames[0]=replaceUserData(frames[0]!,ascii(userData));
 const placeholder=Uint8Array.of(0,0,1,0xb6,0x50,0x00,0x7f);
 const out:RiffChunk[]=[];
 for(let i=0;i<frames.length;){
  if(i+1<frames.length&&vopType(frames[i]!)===1&&vopType(frames[i+1]!)===2){out.push({id:'00dc',data:concat([frames[i]!,frames[i+1]!])},{id:'00dc',data:placeholder});i+=2;}
  else{out.push({id:'00dc',data:frames[i]!});i++;}
 }
 return rebuildAvi(before,out);
}
/** Replaces the AVI chunks at the given positions with not-coded copies of their VOPs. */
export function notCodedAviChunks(avi:Uint8Array,timeIncrementBits:number,positions:readonly number[]):Uint8Array{
 const {before,chunks}=aviChunks(avi);
 return rebuildAvi(before,chunks.map((chunk,i)=>positions.includes(i)?{id:chunk.id,data:notCodedVops(chunk.data,timeIncrementBits,[0])}:chunk));
}
/**
 * Overwrites the Matroska DefaultDuration element (ID 0x23E383, one-byte size) in place with an EBML Void element of the
 * same length, so the track carries no default duration (and no demuxer-set frame rate).
 */
export function voidDefaultDuration(file:Uint8Array):Uint8Array{
 const out=file.slice();
 let found=0;
 for(let i=0;i+4<=out.length;i++){
  if(out[i]!==0x23||out[i+1]!==0xe3||out[i+2]!==0x83||!(out[i+3]!&0x80))continue;
  const total=4+(out[i+3]!&0x7f);
  out[i]=0xec;out[i+1]=0x80|(total-2);out.fill(0,i+2,i+total);
  found++;i+=total-1;
 }
 if(found!==1)throw new Error(`expected one DefaultDuration element, found ${found}`);
 return out;
}
