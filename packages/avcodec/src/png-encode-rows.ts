// SPDX-License-Identifier: LGPL-2.1-or-later
// Prediction and Adam7 selection adapted from pinned pngenc.c; see NOTICE-PNG.
const passes=[[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] as const;
function filter(source:Uint8Array,top:Uint8Array|null,bpp:number,pred:number,out:Uint8Array){
 out[0]=pred;let cost=pred;
 for(let i=0;i<source.length;i++){
  const left=i>=bpp?source[i-bpp]!:0,up=top?.[i]??0,corner=i>=bpp?(top?.[i-bpp]??0):0;
  let value=0;
  if(pred===1)value=left;else if(pred===2)value=up;else if(pred===3)value=(left+up)>>1;
  else if(pred===4){const p=left+up-corner,a=Math.abs(p-left),b=Math.abs(p-up),c=Math.abs(p-corner);value=a<=b&&a<=c?left:b<=c?up:corner;}
  const residual=(source[i]!-value)&255;out[i+1]=residual;cost+=Math.abs(residual<128?residual:residual-256);
 }
 return cost;
}
/** Buffers are borrowed until the next iteration; the deflater copies each row. */
export function* pngEncodeRows(pixels:Uint8Array,width:number,height:number,bits:number,pred:number,interlace:boolean,signal?:AbortSignal):Generator<Uint8Array>{
 const rowBytes=Math.ceil(width*bits/8),bpp=bits>>3;
 const previous=new Uint8Array(rowBytes),current=new Uint8Array(rowBytes),chosen=new Uint8Array(rowBytes+1),trial=new Uint8Array(rowBytes+1);
 for(const [x,y,dx,dy]of interlace?passes:[[0,0,1,1] as const]){
  if(width<=x||height<=y)continue;
  const columns=Math.ceil((width-x)/dx),size=Math.ceil(columns*bits/8);let top:Uint8Array|null=null;
  for(let row=y;row<height;row+=dy){
   signal?.throwIfAborted();const source=current.subarray(0,size);source.fill(0);
   if(!interlace)source.set(pixels.subarray(row*rowBytes,(row+1)*rowBytes));
   else for(let col=0;col<columns;col++){
    if((col&4095)===0)signal?.throwIfAborted();const at=x+col*dx;
    if(bits===1)source[col>>3]=source[col>>3]!|(((pixels[row*rowBytes+(at>>3)]!>>(7-(at&7)))&1)<<(7-(col&7)));
    else source.set(pixels.subarray(row*rowBytes+at*bpp,row*rowBytes+(at+1)*bpp),col*bpp);
   }
   const prediction=bits===1?0:top?pred:pred?1:0,output=chosen.subarray(0,size+1);
   if(prediction===5){let best=Infinity;for(let candidate=0;candidate<5;candidate++){const cost=filter(source,top,bpp,candidate,trial);if(cost<best){best=cost;output.set(trial.subarray(0,size+1));}}}
   else filter(source,top,bpp,prediction,output);
   yield output;
   previous.set(source);top=previous.subarray(0,size);
  }
 }
}
