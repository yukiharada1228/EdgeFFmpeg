// Hand-built CAF files for the CAF demuxer tests: an independent writer of the Apple Core Audio Format layout
// (big-endian chunk headers with 64-bit sizes, the 32-byte desc, pakt with BER-style variable-length integers and an
// info chunk of NUL-terminated pairs), used to reach header and packet table paths that no encoder writes.
export const ascii=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
export const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
const be=(bytes:number,value:bigint|number)=>{const out=new Uint8Array(bytes);let v=BigInt.asUintN(bytes*8,BigInt(value));for(let i=bytes-1;i>=0;i--){out[i]=Number(v&255n);v>>=8n;}return out;};
export const u32=(value:number|bigint)=>be(4,value),u64=(value:number|bigint)=>be(8,value);
export function chunk(tag:string,payload:Uint8Array,declared:bigint|number=payload.length):Uint8Array{return concat(ascii(tag),u64(declared),payload);}
export interface DescFields {readonly rate?:number;readonly tag?:string;readonly flags?:number;readonly bytesPerPacket?:number;readonly framesPerPacket?:number;readonly channels?:number;readonly bits?:number}
export function desc(fields:DescFields={}):Uint8Array{
  const rate=new Uint8Array(8);new DataView(rate.buffer).setFloat64(0,fields.rate??8000);
  return chunk('desc',concat(rate,ascii(fields.tag??'lpcm'),u32(fields.flags??0),u32(fields.bytesPerPacket??2),u32(fields.framesPerPacket??1),u32(fields.channels??1),u32(fields.bits??16)));
}
export const fileHeader=(version=1)=>concat(ascii('caff'),Uint8Array.of(version>>8,version&255,0,0));
export function caf(...chunks:Uint8Array[]):Uint8Array{return concat(fileHeader(),...chunks);}
export const data=(payload:Uint8Array,declared?:bigint|number)=>chunk('data',concat(u32(0),payload),declared??payload.length+4);
/** The variable-length integers of a packet table: seven bits per byte, most significant first, high bit on all but the last. */
export function varlen(value:number):Uint8Array{const groups:number[]=[value&127];let rest=Math.floor(value/128);while(rest){groups.unshift((rest&127)|128);rest=Math.floor(rest/128);}return Uint8Array.from(groups);}
export function pakt(packets:number,valid:number,priming:number,remainder:number,entries:readonly number[]):Uint8Array{return chunk('pakt',concat(u64(packets),u64(valid),u32(priming),u32(remainder),...entries.map(varlen)));}
export function info(entries:readonly (readonly [string,string])[],count=entries.length):Uint8Array{return chunk('info',concat(u32(count),...entries.flatMap(([key,value])=>[ascii(key),Uint8Array.of(0),ascii(value),Uint8Array.of(0)])));}
export function chan(tag:number,bitmap=0,descriptions:readonly number[]=[]):Uint8Array{return chunk('chan',concat(u32(tag),u32(bitmap),u32(descriptions.length),...descriptions.map(label=>concat(u32(label),u32(0),new Uint8Array(12)))));}
/** Deterministic bytes. */
export function noise(length:number,seed:number):Uint8Array{const out=new Uint8Array(length);let state=seed>>>0||1;for(let i=0;i<length;i++){state^=state<<13;state^=state>>>17;state^=state<<5;out[i]=state&255;}return out;}
