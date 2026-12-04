import {pngCase,pngChunk,joinPngChunks,pngFormats} from './png-cases.js';
export function pngLocoCase(width:number,height:number,depth:number,type:number,interlace:number,filter:number,transparency=false){
 const row=pngCase(width,height,depth,type,interlace,filter,transparency,7,true,9),view=new DataView(row.data.buffer),chunks:Uint8Array[]=[];
 for(let at=8;at<row.data.length;){const length=view.getUint32(at),end=at+12+length,name=String.fromCharCode(...row.data.subarray(at+4,at+8));if(name==='IHDR'){const header=row.data.slice(at+8,end-4);header[11]=64;chunks.push(pngChunk(name,header));}else chunks.push(row.data.subarray(at,end));at=end;}
 return {...row,name:row.name+'/loco',data:joinPngChunks(chunks)};
}
export const pngLocoGroups=pngFormats.flatMap(([type,depth])=>[0,1].flatMap(interlace=>[false,true].filter(t=>!t||type===3||type===2||type===0&&depth>1).map(transparency=>({type,depth,interlace,transparency,name:`c${type}d${depth} i${interlace} t${Number(transparency)}` }))));
