// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of libavcodec/ttadata.c/h and the scalar ttadsp.c/ttaencdsp.c filters (pinned FFmpeg 946fcce0). See NOTICE-TTA.

/** ff_tta_shift_1; ff_tta_shift_16 is the same table offset by four entries. */
export const ttaShift1:readonly number[]=Object.freeze([
 0x00000001,0x00000002,0x00000004,0x00000008,0x00000010,0x00000020,0x00000040,0x00000080,
 0x00000100,0x00000200,0x00000400,0x00000800,0x00001000,0x00002000,0x00004000,0x00008000,
 0x00010000,0x00020000,0x00040000,0x00080000,0x00100000,0x00200000,0x00400000,0x00800000,
 0x01000000,0x02000000,0x04000000,0x08000000,0x10000000,0x20000000,0x40000000,0x80000000,
 0x80000000,0x80000000,0x80000000,0x80000000,0x80000000,0x80000000,0x80000000,0x80000000,
 0xFFFFFFFF
]);
/** ff_tta_shift_16[k]; indices beyond the C table read as undefined there too, so they are refused. */
export function ttaShift16(k:number):number{const value=ttaShift1[k+4];if(value===undefined)throw new RangeError('TTA Rice parameter outside the shift table');return value;}
export function ttaShift1At(k:number):number{const value=ttaShift1[k];if(value===undefined)throw new RangeError('TTA Rice parameter outside the shift table');return value;}
/** ff_tta_filter_configs, indexed by bytes per sample minus one. */
export const ttaFilterConfigs:readonly number[]=Object.freeze([10,9,10,12]);

/** TTAFilter: shift, round and error plus the eight-tap qm/dx/dl state (MAX_ORDER 16 storage, eight used). */
export interface TtaFilter {shift:number;round:number;error:number;readonly qm:Int32Array;readonly dx:Int32Array;readonly dl:Int32Array}
/** TTARice: uint32 k0, k1, sum0 and sum1. */
export interface TtaRice {k0:number;k1:number;sum0:number;sum1:number}
export interface TtaChannel {predictor:number;readonly filter:TtaFilter;readonly rice:TtaRice}

export function createTtaChannel():TtaChannel{
 return {predictor:0,filter:{shift:0,round:0,error:0,qm:new Int32Array(16),dx:new Int32Array(16),dl:new Int32Array(16)},rice:{k0:0,k1:0,sum0:0,sum1:0}};
}
/** ff_tta_rice_init. */
export function ttaRiceInit(rice:TtaRice,k0:number,k1:number):void{rice.k0=k0;rice.k1=k1;rice.sum0=ttaShift16(k0);rice.sum1=ttaShift16(k1);}
/** ff_tta_filter_init: memset, then shift and round = shift_1[shift-1]. */
export function ttaFilterInit(filter:TtaFilter,shift:number):void{
 filter.qm.fill(0);filter.dx.fill(0);filter.dl.fill(0);filter.error=0;
 filter.shift=shift;filter.round=ttaShift1At(shift-1)|0;
}
/** Shared predictor/decorrelation arithmetic: PRED(x,k) = (int32)((((uint64)x << k) - x) >> k).
 * |x*(2^k-1)| < 2^36 is exact in a double, and bits k..k+31 of the 64-bit value equal the arithmetic shift. */
export function ttaPredict(x:number,k:number):number{const scale=2**k;return Math.floor((x*(scale-1))/scale)|0;}

/** tta_filter_process_c (decoder). qm is uint32 in the C code: all products and sums wrap modulo 2^32. */
export function ttaDecodeFilter(filter:TtaFilter,input:number):number{
 const {qm,dx,dl}=filter;
 if(filter.error<0)for(let i=0;i<8;i++)qm[i]=(qm[i]!-dx[i]!)|0;
 else if(filter.error>0)for(let i=0;i<8;i++)qm[i]=(qm[i]!+dx[i]!)|0;
 let round=filter.round;
 for(let i=0;i<8;i++)round=(round+Math.imul(dl[i]!,qm[i]!))|0;
 dx[0]=dx[1]!;dx[1]=dx[2]!;dx[2]=dx[3]!;dx[3]=dx[4]!;
 dl[0]=dl[1]!;dl[1]=dl[2]!;dl[2]=dl[3]!;dl[3]=dl[4]!;
 dx[4]=(dl[4]!>>30)|1;
 dx[5]=((dl[5]!>>30)|2)&~1;
 dx[6]=((dl[6]!>>30)|2)&~1;
 dx[7]=((dl[7]!>>30)|4)&~3;
 filter.error=input;
 const out=(input+(round>>filter.shift))|0;
 dl[4]=-dl[5]!|0;dl[5]=-dl[6]!|0;
 dl[6]=(out-dl[7]!)|0;dl[7]=out;
 dl[5]=(dl[5]!+dl[6]!)|0;dl[4]=(dl[4]!+dl[5]!)|0;
 return out;
}
/** ttaenc_filter_process_c (encoder). The int32 C arithmetic wraps like the compiled object code. */
export function ttaEncodeFilter(filter:TtaFilter,input:number):number{
 const {qm,dx,dl}=filter;
 if(filter.error<0)for(let i=0;i<8;i++)qm[i]=(qm[i]!-dx[i]!)|0;
 else if(filter.error>0)for(let i=0;i<8;i++)qm[i]=(qm[i]!+dx[i]!)|0;
 let round=filter.round;
 for(let i=0;i<8;i++)round=(round+Math.imul(dl[i]!,qm[i]!))|0;
 dx[0]=dx[1]!;dx[1]=dx[2]!;dx[2]=dx[3]!;dx[3]=dx[4]!;
 dl[0]=dl[1]!;dl[1]=dl[2]!;dl[2]=dl[3]!;dl[3]=dl[4]!;
 dx[4]=(dl[4]!>>30)|1;
 dx[5]=((dl[5]!>>30)|2)&~1;
 dx[6]=((dl[6]!>>30)|2)&~1;
 dx[7]=((dl[7]!>>30)|4)&~3;
 dl[4]=-dl[5]!|0;dl[5]=-dl[6]!|0;
 dl[6]=(input-dl[7]!)|0;dl[7]=input;
 dl[5]=(dl[5]!+dl[6]!)|0;dl[4]=(dl[4]!+dl[5]!)|0;
 const out=(input-(round>>filter.shift))|0;
 filter.error=out;
 return out;
}

const crcTable=(()=>{const table=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;table[n]=c>>>0;}return table;})();
/** av_crc(AV_CRC_32_IEEE_LE, state, ...) without the final inversion; callers start at 0xffffffff and xor at the end. */
export function ttaCrcUpdate(state:number,data:Uint8Array,start=0,end=data.length):number{
 let crc=state>>>0;for(let i=start;i<end;i++)crc=(crcTable[(crc^data[i]!)&255]!^(crc>>>8))>>>0;return crc;
}
/** CRC32 as TTA stores it: av_crc(table, UINT32_MAX, data) ^ UINT32_MAX. */
export function ttaCrc32(data:Uint8Array,start=0,end=data.length):number{return (ttaCrcUpdate(0xffffffff,data,start,end)^0xffffffff)>>>0;}
