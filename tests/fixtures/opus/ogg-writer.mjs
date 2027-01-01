// Fixture tooling only: a minimal Ogg Opus writer (RFC 7845) for raw Opus packets. It writes the OpusHead and
// OpusTags header pages and one audio page per `packetsPerPage` packets with the 48 kHz granule position of the last
// completed packet; `endGranule` (when given) replaces the final page's granule for end trimming.

const CRC_TABLE=(()=>{const t=new Uint32Array(256);for(let i=0;i<256;i++){let r=i<<24;for(let k=0;k<8;k++)r=r&0x80000000?((r<<1)^0x04c11db7)>>>0:(r<<1)>>>0;t[i]=r>>>0;}return t;})();
function crc(bytes){let c=0;for(const b of bytes)c=((c<<8)^CRC_TABLE[((c>>>24)^b)&0xff])>>>0;return c>>>0;}

/** The 48 kHz duration of an Opus packet (TOC and frame count). */
export function opusPacketSamples(packet){
 const toc=packet[0],config=toc>>3,code=toc&3;
 const size=config<12?[480,960,1920,2880][config&3]:config<16?[480,960][config&1]:[120,240,480,960][config&3];
 const frames=code===0?1:code<3?2:packet[1]&0x3f;
 return size*frames;
}
function page(serial,sequence,granule,flags,segmentsData){
 const lacing=[];
 for(const data of segmentsData){let n=data.length;while(n>=255){lacing.push(255);n-=255;}lacing.push(n);}
 if(lacing.length>255)throw new Error('too many segments for one page');
 const bodyLength=segmentsData.reduce((a,d)=>a+d.length,0);
 const out=new Uint8Array(27+lacing.length+bodyLength),view=new DataView(out.buffer);
 out.set([0x4f,0x67,0x67,0x53,0,flags]);
 view.setBigInt64(6,BigInt(granule),true);
 view.setUint32(14,serial,true);view.setUint32(18,sequence,true);
 out[26]=lacing.length;out.set(lacing,27);
 let at=27+lacing.length;for(const d of segmentsData){out.set(d,at);at+=d.length;}
 view.setUint32(22,crc(out),true);
 return out;
}
/** OpusHead for mapping family 0 (channels 1/2) or 1 (streams, coupled, mapping). */
export function opusHead({channels,preSkip=312,inputRate=48000,gain=0,family=0,streams,coupled,mapping}){
 const head=new Uint8Array(family?21+channels:19),view=new DataView(head.buffer);
 head.set(new TextEncoder().encode('OpusHead'));head[8]=1;head[9]=channels;
 view.setUint16(10,preSkip,true);view.setUint32(12,inputRate,true);view.setInt16(16,gain,true);head[18]=family;
 if(family){head[19]=streams;head[20]=coupled;head.set(mapping,21);}
 return head;
}
export function writeOggOpus(packets,{head,serial=0x4f505553,packetsPerPage=4,endGranule,vendor='EdgeFFmpeg fixture'}){
 const tags=new Uint8Array(8+4+vendor.length+4),tv=new DataView(tags.buffer);
 tags.set(new TextEncoder().encode('OpusTags'));tv.setUint32(8,vendor.length,true);tags.set(new TextEncoder().encode(vendor),12);tv.setUint32(12+vendor.length,0,true);
 const pages=[page(serial,0,0,2,[head]),page(serial,1,0,0,[tags])];
 let granule=0,sequence=2;
 for(let i=0;i<packets.length;i+=packetsPerPage){
  const group=packets.slice(i,i+packetsPerPage);
  for(const p of group)granule+=p.samples;
  const last=i+packetsPerPage>=packets.length;
  pages.push(page(serial,sequence++,last&&endGranule!==undefined?endGranule:granule,last?4:0,group.map(p=>p.data)));
 }
 const total=pages.reduce((a,p)=>a+p.length,0),out=new Uint8Array(total);let at=0;
 for(const p of pages){out.set(p,at);at+=p.length;}
 return out;
}
/** opus_demo .bit streams (RFC 6716 test vectors): 32-bit big-endian length, 32-bit final range, packet. */
export function readOpusDemo(bytes){
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),out=[];let at=0;
 while(at+8<=bytes.length){const len=view.getUint32(at);at+=8;out.push(bytes.slice(at,at+len));at+=len;}
 return out;
}
