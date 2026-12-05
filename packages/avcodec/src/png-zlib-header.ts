/** Definite zlib rejections in canonical IHDR/IDAT/IEND packets only.
 * This is not a deflate decoder. Incomplete or unsupported chunk layouts are
 * left to the owned decoder, including all resource and exact-raster guards. */
export function pngZlibHeaderRejected(data:Uint8Array):boolean{
 if(data.length<45||![137,80,78,71,13,10,26,10].every((byte,i)=>data[i]===byte))return false;
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength);if(view.getUint32(8)!==13||view.getUint32(12)!==0x49484452)return false;
 const prefix=new Uint8Array(7);let used=0,at=33,ended=false,idat=false;
 while(data.length-at>=12){const length=view.getUint32(at),end=at+12+length;if(end>data.length)return false;const type=view.getUint32(at+4);
  if(type===0x49444154){idat=true;const count=Math.min(7-used,length);prefix.set(data.subarray(at+8,at+8+count),used);used+=count;}
  else if(type===0x49454e44&&length===0){ended=true;at=end;break;}else return false;at=end;
 }
 if(!idat||!ended||at!==data.length||used<2)return false;
 const cmf=prefix[0]!,flg=prefix[1]!;
 if((cmf&15)!==8||(cmf>>>4)>7||(cmf*256+flg)%31!==0)return true;
 if(flg&32)return used>=6;
 if(used<3)return false;const block=(prefix[2]!>>>1)&3;if(block===3)return true;
 if(block===0&&used===7){const length=prefix[3]!|(prefix[4]!<<8),complement=prefix[5]!|(prefix[6]!<<8);return (length^complement)!==65535;}
 return false;
}
