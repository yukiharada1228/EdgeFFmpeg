// Naive Ogg page tools for the Ogg tests, written from the Ogg bitstream specification (RFC 3533) independently of the
// port: a bitwise CRC, a page reader, a packet reassembler and a page writer with configurable segmentation, used to
// build crafted inputs (re-paged streams, resync garbage, corrupt pages, skeleton, chained and multiplexed files).

/** The page CRC: polynomial 0x04c11db7, MSB first, initial 0, no final xor, computed bit by bit. */
export function naiveOggCrc(bytes:Uint8Array):number{
  let crc=0;
  for(const byte of bytes){
    crc^=byte<<24;
    for(let bit=0;bit<8;bit++)crc=(crc&0x80000000)?((crc<<1)^0x04c11db7)>>>0:(crc<<1)>>>0;
  }
  return crc>>>0;
}
export interface NaivePage {readonly offset:number;readonly version:number;readonly flags:number;readonly granule:bigint;readonly serial:number;readonly sequence:number;readonly segments:readonly number[];readonly data:Uint8Array;readonly crcValid:boolean}
/** Pages in file order (only pages that start right after the previous one; no resynchronisation). */
export function readPages(bytes:Uint8Array):NaivePage[]{
  const pages:NaivePage[]=[];let at=0;
  while(at+27<=bytes.length&&bytes[at]===0x4f&&bytes[at+1]===0x67&&bytes[at+2]===0x67&&bytes[at+3]===0x53){
    const view=new DataView(bytes.buffer,bytes.byteOffset+at);const count=bytes[at+26]!;
    const segments=[...bytes.subarray(at+27,at+27+count)],size=segments.reduce((a,b)=>a+b,0),end=at+27+count+size;
    if(end>bytes.length)break;
    const page=Uint8Array.from(bytes.subarray(at,end));page.fill(0,22,26);
    pages.push({offset:at,version:bytes[at+4]!,flags:bytes[at+5]!,granule:view.getBigUint64(6,true),serial:view.getUint32(14,true),sequence:view.getUint32(18,true),segments,data:bytes.slice(at+27+count,end),crcValid:naiveOggCrc(page)===view.getUint32(22,true)});
    at=end;
  }
  return pages;
}
export interface NaivePacket {readonly serial:number;readonly data:Uint8Array;
  /** Granule of the page where the packet ends. */
  readonly granule:bigint;readonly bos:boolean;readonly eos:boolean}
/** Reassembles packets per serial, in the order their last segment appears. */
export function readPackets(bytes:Uint8Array):NaivePacket[]{
  const out:NaivePacket[]=[],pending=new Map<number,number[]>();
  for(const page of readPages(bytes)){
    let at=0,current=pending.get(page.serial)??[];
    page.segments.forEach((segment,index)=>{
      current.push(...page.data.subarray(at,at+segment));at+=segment;
      if(segment<255){out.push({serial:page.serial,data:Uint8Array.from(current),granule:page.granule,bos:(page.flags&2)!==0,eos:(page.flags&4)!==0&&index===page.segments.length-1});current=[];}
    });
    pending.set(page.serial,current);
  }
  return out;
}
/** One page of the writer. */
export interface PageSpec {readonly serial:number;readonly flags:number;readonly granule:bigint;readonly sequence:number;readonly segments:readonly number[];readonly data:Uint8Array}
export function writePage(spec:PageSpec):Uint8Array{
  const out=new Uint8Array(27+spec.segments.length+spec.data.length),view=new DataView(out.buffer);
  out.set([0x4f,0x67,0x67,0x53,0,spec.flags]);view.setBigUint64(6,BigInt.asUintN(64,spec.granule),true);view.setUint32(14,spec.serial,true);view.setUint32(18,spec.sequence,true);
  out[26]=spec.segments.length;out.set(spec.segments,27);out.set(spec.data,27+spec.segments.length);
  view.setUint32(22,naiveOggCrc(out),true);
  return out;
}
/**
 * Re-pages the packets of one logical stream: header packets (the first `headers`) each end a page as the spec asks,
 * data packets are laced into pages of at most `maxSegments` segments; a page where no packet ends carries granule -1.
 */
export function repage(packets:readonly NaivePacket[],options:{readonly serial:number;readonly headers:number;readonly maxSegments:number;readonly flushEvery?:number}):Uint8Array[]{
  const pages:Uint8Array[]=[];let sequence=0,segments:number[]=[],data:number[]=[],granule=-1n,flags=0,packetsOnPage=0;
  const flush=(eos:boolean)=>{pages.push(writePage({serial:options.serial,flags:flags|(eos?4:0),granule,sequence:sequence++,segments,data:Uint8Array.from(data)}));segments=[];data=[];granule=-1n;flags=0;packetsOnPage=0;};
  packets.forEach((packet,index)=>{
    const lacing:number[]=[];let left=packet.data.length;while(left>=255){lacing.push(255);left-=255;}lacing.push(left);
    let at=0,continued=false;
    for(const lace of lacing){
      if(segments.length===options.maxSegments)flush(false);
      if(continued&&!segments.length)flags|=1;
      if(index===0&&!pages.length&&!segments.length)flags|=2;
      segments.push(lace);data.push(...packet.data.subarray(at,at+lace));at+=lace;continued=true;
    }
    granule=index<options.headers?0n:packet.granule;packetsOnPage++;
    const last=index===packets.length-1;
    if(index<options.headers&&(index===0||index===options.headers-1))flush(false);
    else if(last)flush(true);
    else if(options.flushEvery&&packetsOnPage>=options.flushEvery)flush(false);
  });
  return pages;
}
export const concat=(parts:readonly Uint8Array[])=>{const out=new Uint8Array(parts.reduce((a,b)=>a+b.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
