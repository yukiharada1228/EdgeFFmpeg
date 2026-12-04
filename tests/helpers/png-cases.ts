import {deflateSync} from 'node:zlib';
export interface PngCase {name:string;data:Uint8Array;width:number;height:number;depth:number;type:number;interlace:number}
export function pngChunk(type:string,body:Uint8Array):Uint8Array{
 const out=new Uint8Array(body.length+12),view=new DataView(out.buffer);view.setUint32(0,body.length);for(let i=0;i<4;i++)out[4+i]=type.charCodeAt(i);out.set(body,8);let crc=0xffffffff;
 for(let i=4;i<out.length-4;i++){crc^=out[i]!;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}view.setUint32(out.length-4,(crc^0xffffffff)>>>0);return out;
}
export function joinPngChunks(chunks:readonly Uint8Array[]):Uint8Array{const out=new Uint8Array(8+chunks.reduce((sum,c)=>sum+c.length,0));out.set([137,80,78,71,13,10,26,10]);let at=8;for(const chunk of chunks){out.set(chunk,at);at+=chunk.length;}return out;}
const passes=[[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] as const;
const paeth=(a:number,b:number,c:number)=>{const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;};
export function pngCase(width:number,height:number,depth:number,type:number,interlace:number,filter:number,transparency=false,split=1,padBits=false,seed=0):PngCase{
 const channels=type===0||type===3?1:type===2?3:type===4?2:4,header=new Uint8Array(13),h=new DataView(header.buffer);h.setUint32(0,width);h.setUint32(4,height);header.set([depth,type,0,0,interlace],8);
 const chunks=[pngChunk('IHDR',header)];
 if(type===3){const palette=Uint8Array.from({length:3*(1<<depth)},(_,i)=>(i*71+29)&255);chunks.push(pngChunk('PLTE',palette));if(transparency)chunks.push(pngChunk('tRNS',Uint8Array.from({length:1<<depth},(_,i)=>(i*67)&255)));}
 else if(transparency){const alpha=new Uint8Array(type===0?2:6),view=new DataView(alpha.buffer);for(let c=0;c<alpha.length/2;c++)view.setUint16(c*2,c===0&&!(filter&1)?0:((c*47+13+seed*31)&((1<<Math.min(depth,8))-1)));chunks.push(pngChunk('tRNS',alpha));}
 const rows:Uint8Array[]=[];
 for(const [x0,y0,dx,dy]of interlace?passes:[[0,0,1,1] as const]){
  const w=Math.max(0,Math.ceil((width-x0)/dx)),h=Math.max(0,Math.ceil((height-y0)/dy));if(!w||!h)continue;const rowBytes=Math.ceil(w*channels*depth/8),bpp=Math.max(1,Math.ceil(channels*depth/8));let previous=new Uint8Array(rowBytes);
  for(let y=0;y<h;y++){const row=new Uint8Array(rowBytes),encoded=new Uint8Array(rowBytes+1),f=filter===5?y%5:filter;encoded[0]=f;
   for(let x=0;x<w;x++)for(let c=0;c<channels;c++){
    const ox=x0+x*dx,oy=y0+y*dy,value=(ox*37+oy*53+c*47+13+seed*31)&(depth===16?65535:(1<<depth)-1);
    if(depth<8){const bit=x*depth;row[bit>>>3]!|=value<<(8-depth-(bit&7));}
    else if(depth===8)row[x*channels+c]=value;
    else{row[(x*channels+c)*2]=(value+ox*251+oy*1021)>>>8;row[(x*channels+c)*2+1]=value&255;}
   }
   if(padBits&&depth<8&&(w*channels*depth)%8)row[rowBytes-1]!|=(1<<(8-(w*channels*depth)%8))-1;
   for(let x=0;x<rowBytes;x++){const left=x>=bpp?row[x-bpp]!:0,up=previous[x]!,upperLeft=x>=bpp?previous[x-bpp]!:0,predictor=f===0?0:f===1?left:f===2?up:f===3?(left+up)>>>1:paeth(left,up,upperLeft);encoded[x+1]=(row[x]!-predictor)&255;}
   rows.push(encoded);previous=row;
  }
 }
 const raw=new Uint8Array(rows.reduce((n,r)=>n+r.length,0));let at=0;for(const row of rows){raw.set(row,at);at+=row.length;}const compressed=deflateSync(raw);
 for(let at=0;at<compressed.length;at+=split)chunks.push(pngChunk('IDAT',compressed.subarray(at,at+split)));chunks.push(pngChunk('IEND',new Uint8Array()));
 return {name:`${width}x${height}/d${depth}/c${type}/i${interlace}/f${filter}/t${Number(transparency)}/s${split}/p${Number(padBits)}/seed${seed}`,data:joinPngChunks(chunks),width,height,depth,type,interlace};
}
export const pngFormats=[[0,1],[0,2],[0,4],[0,8],[0,16],[2,8],[2,16],[3,1],[3,2],[3,4],[3,8],[4,8],[4,16],[6,8],[6,16]] as const;
