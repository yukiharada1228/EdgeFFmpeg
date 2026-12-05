/** PNG IEEE CRC32; shared by framing and bounded color inspection. */
export function pngCrc32(data:Uint8Array,start:number,end:number,signal?:AbortSignal):number{
 let crc=0xffffffff;for(let i=start;i<end;i++){if((i&4095)===0)signal?.throwIfAborted();crc^=data[i]!;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;
}
