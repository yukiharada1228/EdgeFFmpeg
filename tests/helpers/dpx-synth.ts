// DPX files with arbitrary header fields for the decoder tests (the SMPTE 268M layout dpx.c reads), independent of
// the ported encoder: magic, data offset, version, encryption key, size, descriptor, transfer and colorimetric codes,
// bit depth, packing, encoding, creator and input device strings, aspect ratio and the film/television header fields.
export interface DpxSpec {
 readonly width:number;readonly height:number;readonly descriptor:number;readonly bits:number;
 readonly payload:Uint8Array;
 readonly big?:boolean;readonly packing?:number;readonly encoding?:number;readonly offset?:number;
 readonly version?:string;readonly encryption?:number;readonly transfer?:number;readonly colorimetric?:number;
 readonly creator?:string;readonly device?:string;readonly sar?:readonly [number,number];
 readonly filmRate?:number;readonly tvRate?:number;readonly timecode?:number;readonly range?:readonly [number,number];
 /** Bytes appended after the payload. */
 readonly trailing?:number;
 /** Overrides the magic bytes. */
 readonly magic?:string;
}
export function writeDpx(spec:DpxSpec):Uint8Array{
 const offset=spec.offset??1664,big=spec.big??true,header=new Uint8Array(Math.max(offset,1664)),view=new DataView(header.buffer);
 const text=(at:number,value:string)=>{for(let i=0;i<value.length;i++)header[at+i]=value.charCodeAt(i);};
 const u32=(at:number,value:number)=>view.setUint32(at,value>>>0,!big),u16=(at:number,value:number)=>view.setUint16(at,value&0xffff,!big),f32=(at:number,value:number)=>view.setFloat32(at,value,!big);
 text(0,spec.magic??(big?'SDPX':'XPDS'));
 u32(4,offset);text(8,spec.version??'V1.0');
 if(spec.creator)text(160,spec.creator);
 u32(660,spec.encryption??0xffffffff);
 u32(772,spec.width);u32(776,spec.height);
 header[800]=spec.descriptor;header[801]=spec.transfer??4;header[802]=spec.colorimetric??4;header[803]=spec.bits;
 u16(804,spec.packing??1);u16(806,spec.encoding??0);
 if(spec.device)text(1556,spec.device);
 const [num,den]=spec.sar??[0,1];u32(1628,num);u32(1632,den);
 if(spec.filmRate!==undefined&&offset>=1728)f32(1724,spec.filmRate);
 if(spec.timecode!==undefined&&offset>=1924)u32(1920,spec.timecode);
 if(spec.tvRate!==undefined&&offset>=1944)f32(1940,spec.tvRate);
 if(spec.range&&offset>=1968){f32(1952,spec.range[0]);f32(1964,spec.range[1]);}
 const out=new Uint8Array(offset+spec.payload.length+(spec.trailing??0));
 out.set(header.subarray(0,offset));out.set(spec.payload,offset);
 return out;
}
/** 8-bit rows of `components * width` bytes, padded to 32 bits unless `aligned` is false. */
export function dpx8Payload(width:number,height:number,components:number,samples:Uint8Array,aligned=true):Uint8Array{
 const row=width*components,stride=aligned?(row+3)&~3:row,out=new Uint8Array(stride*height);
 for(let y=0;y<height;y++)out.set(samples.subarray(y*row,y*row+row),y*stride);
 return out;
}
/**
 * 10-bit RGB pixels (R, G, B per pixel, 0..1023) as one 32-bit word each: method A (packing 1) from bit 31 down with
 * the two padding bits at the bottom, method B (packing 2) with the padding at the top. `pad` fills the padding bits.
 */
export function dpx10RgbPayload(rgb:Uint16Array,big:boolean,method:'A'|'B',pad=0):Uint8Array{
 const pixels=rgb.length/3,out=new Uint8Array(4*pixels),view=new DataView(out.buffer);
 for(let i=0;i<pixels;i++){
  const r=rgb[3*i]!&1023,g=rgb[3*i+1]!&1023,b=rgb[3*i+2]!&1023;
  const word=method==='A'?((r<<22)|(g<<12)|(b<<2)|(pad&3)):(((pad&3)<<30)|(r<<20)|(g<<10)|b);
  view.setUint32(4*i,word>>>0,!big);
 }
 return out;
}
