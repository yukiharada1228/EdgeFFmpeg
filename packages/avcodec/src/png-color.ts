// SPDX-License-Identifier: LGPL-2.1-or-later
// PNG color chunks adapt pinned pngenc.c and libavutil/csp.c. See NOTICE-PNG.
import {PngError} from './png-error.js';
const d65=[31270,32900],illuminantC=[31000,31600];
const chromaticities:Record<number,readonly number[]>={
 1:[...d65,64000,33000,30000,60000,15000,6000],
 4:[...illuminantC,67000,33000,21000,71000,14000,8000],
 5:[...d65,64000,33000,29000,60000,15000,6000],
 6:[...d65,63000,34000,31000,59500,15500,7000],
 7:[...d65,63000,34000,31000,59500,15500,7000],
 8:[...illuminantC,68100,31900,24300,69200,14500,4900],
 9:[...d65,70800,29200,17000,79700,13100,4600],
 10:[33333,33333,73500,26500,27400,71800,16700,900],
 11:[31400,35100,68000,32000,26500,69000,15000,6000],
 12:[...d65,68000,32000,26500,69000,15000,6000],
 22:[...d65,63000,34000,29500,60500,15500,7700],
 // Native AVR(d) truncates d*100000+0.5, including negative coordinates.
 256:[...d65,73000,28000,16500,84000,10000,-2999],
};
const gamma:Record<number,number>={1:45455,4:45455,5:35714,6:45455,7:45455,8:100000,12:45455,13:45455,14:45455,15:45455,17:38462,256:45455};
export interface PngColorChunk {readonly name:string;readonly data:Uint8Array}
/** Snapshot frame color tags before asynchronous encoding. Numeric values use
 * the pinned AVColor enums; the existing QOI 'linear' annotation is equivalent to 8. */
export function pngColorChunks(metadata:Readonly<Record<string,unknown>>):readonly PngColorChunk[]{
 const primaries=metadata.colorPrimaries??2,transfer=metadata.colorTransfer===undefined?2:metadata.colorTransfer==='linear'?8:metadata.colorTransfer,range=metadata.colorRange??0;
 if(metadata.colorPrimaries===null||!Number.isInteger(primaries)||!(Number(primaries)>=0&&Number(primaries)<=22||primaries===256))throw new PngError('Invalid PNG encoder color primaries');
 if(!Number.isInteger(transfer)||!(Number(transfer)>=0&&Number(transfer)<=18||transfer===256))throw new PngError('Unsupported PNG encoder color transfer');
 if(metadata.colorRange===null||!Number.isInteger(range)||Number(range)<0||Number(range)>2)throw new PngError('Invalid PNG encoder color range');
 const p=primaries as number,t=transfer as number,chunks:PngColorChunk[]=[];
 if(p===1&&t===13)chunks.push({name:'sRGB',data:Uint8Array.of(1)});
 else if(t!==2)chunks.push({name:'cICP',data:Uint8Array.of(p,t,0,range===1?0:1)});
 const values=chromaticities[p];if(values){const data=new Uint8Array(32),view=new DataView(data.buffer);for(let i=0;i<values.length;i++)view.setUint32(i*4,values[i]!);chunks.push({name:'cHRM',data});}
 const g=gamma[t];if(g!==undefined){const data=new Uint8Array(4);new DataView(data.buffer).setUint32(0,g);chunks.push({name:'gAMA',data});}
 return chunks;
}
/** Pinned csp.c uses exact rationals and the first matching standard primary.
 * Three integer units represent one PNG coordinate unit; this keeps WP_E=1/3 exact. */
export function pngColorPrimaryFromCoordinates(values:readonly number[]):number{
 for(const [name,reference]of Object.entries(chromaticities)){const primary=Number(name);if(primary>=23)continue;let delta=0n;for(let i=0;i<8;i++){const actual=BigInt(values[i]!|0)*3n,expected=primary===10&&i<2?100000n:BigInt(reference[i]!)*3n,difference=actual-expected;delta+=difference<0n?-difference:difference;}if(delta<300n)return primary;}
 return 2;
}
