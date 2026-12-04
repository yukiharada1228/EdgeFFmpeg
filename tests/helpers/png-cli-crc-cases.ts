import {pngCase} from './png-cases.js';
export const pngCrcCases=['IHDR','IDAT','IEND'] as const;
export function pngCrcStream(type:typeof pngCrcCases[number]){
 const rows=[0,1,2].map(seed=>pngCase(3,5,8,6,1,seed,false,7,false,seed).data),first=rows[0]!,view=new DataView(first.buffer,first.byteOffset,first.byteLength);
 for(let at=8;at<first.length;){const length=view.getUint32(at),end=at+length+12;if(String.fromCharCode(...first.subarray(at+4,at+8))===type){first[end-1]=first[end-1]!^1;break;}at=end;}
 const input=new Uint8Array(rows.reduce((n,row)=>n+row.length,0));let at=0;for(const row of rows){input.set(row,at);at+=row.length;}return input;
}
export const pngCrcOutputs=[{codec:null,format:'rawvideo'},{codec:null,format:'framecrc'},{codec:'rawvideo',format:'rawvideo'},{codec:'rawvideo',format:'framecrc'},{codec:'rawvideo',format:'image2pipe'},{codec:'copy',format:'rawvideo'},{codec:'copy',format:'framecrc'},{codec:'copy',format:'image2pipe'}] as const;
