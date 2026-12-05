import {pngCase,pngChunk,pngFormats,joinPngChunks} from './png-cases.js';
export const pngSbitSpecs=['valid','unequal','short','long','zero','too-large','duplicate','late','context','late-context','trans-context','geometry'] as const;
export const pngSbitOptions=[[],['-vf','null'],['-vf','copy'],['-vf','scale=3:5'],['-vf','format=rgb24'],['-vf','scale=7:9'],['-pix_fmt','rgba'],['-bits_per_raw_sample','0'],['-bits_per_raw_sample','2'],['-ss','0.04'],['-ss','1']] as const;
export function withPngSbit(bytes:Uint8Array,bodies:readonly Uint8Array[],late=false){const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),chunks:Uint8Array[]=[];let inserted=false;for(let at=8;at<bytes.length;){const length=v.getUint32(at),end=at+length+12,name=String.fromCharCode(...bytes.subarray(at+4,at+8));if(!inserted&&name===(late?'IEND':'IDAT')){chunks.push(...bodies.map(b=>pngChunk('sBIT',b)));inserted=true;}chunks.push(bytes.subarray(at,end));at=end;}return joinPngChunks(chunks);}
export function pngSbitBytes(spec:typeof pngSbitSpecs[number],type:number,depth:number){const channels=type===3?3:type===0?1:type===2?3:type===4?2:4,max=type===3?8:depth,bits=Math.max(1,Math.floor(max/2)),body=new Uint8Array(channels).fill(bits),valid=(b=body,w=3,h=5,trans=false)=>withPngSbit(pngCase(w,h,depth,type,0,4,trans,4096,false,3).data,[b]),absent=(w=3,h=5)=>pngCase(w,h,depth,type,1,5,false,4096,false,9).data;
 if(spec==='context')return Uint8Array.from(Buffer.concat([valid(),absent(),valid(new Uint8Array(channels).fill(Math.min(max,bits+1)))]));
 if(spec==='late-context')return Uint8Array.from(Buffer.concat([absent(),valid(),absent()]));
 if(spec==='trans-context'){const trans=type===3||type===2||type===0&&depth>1;return Uint8Array.from(Buffer.concat([valid(body,3,5,trans),absent(),valid()]));}
 if(spec==='geometry')return Uint8Array.from(Buffer.concat([valid(),valid(body,7,9),absent()]));
 if(spec==='unequal')return valid(Uint8Array.from({length:channels},(_,i)=>Math.min(max,i+1)));
 if(spec==='short')return valid(body.subarray(0,channels-1));
 if(spec==='long')return valid(Uint8Array.from([...body,255]));
 if(spec==='zero')return valid(new Uint8Array(channels));
 if(spec==='too-large')return valid(new Uint8Array(channels).fill(max+1));
 if(spec==='duplicate')return withPngSbit(absent(),[body,new Uint8Array(channels).fill(255)]);
 if(spec==='late')return withPngSbit(absent(),[body],true);
 return valid();
}
export const pngSbitGroups=pngSbitSpecs.flatMap(spec=>pngFormats.flatMap(([type,depth])=>pngSbitOptions.map((options,index)=>({spec,type,depth,options,name:spec+' c'+type+'d'+depth+' option'+index}))));
export function pngSbitCases(g:typeof pngSbitGroups[number],route='image2pipe'){const bytes=pngSbitBytes(g.spec,g.type,g.depth),before=route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png'];return ['rawvideo','png','copy'].filter(c=>c!=='copy'||!g.options.includes('-vf' as never)).flatMap(codec=>['framecrc','image2pipe'].flatMap(format=>[0,2,null].map(limit=>({name:g.name+' '+JSON.stringify({route,codec,format,limit}),bytes,before,nativeBefore:[...before,'-threads:v','16'],nativeAfter:[...g.options.map(v=>v==='copy'?'null':v),'-c:v',codec,...(codec==='png'?['-compression_level','0']:[]),...(limit===null?[]:['-frames:v',String(limit)]),'-bitexact','-f',format],after:[...g.options,'-c:v',codec,...(codec==='png'?['-compression_level','0']:[]),...(limit===null?[]:['-frames:v',String(limit)]),'-bitexact','-f',format]}))));}

export function pngSbitWorkerBytes(){const frames:Uint8Array[]=[];for(let i=0;i<35;i++){const p=pngCase(3,5,8,3,i%2,4,i===0,4096,false,i).data,bits=i===0?4:i===1?2:i===19?6:0;frames.push(bits?withPngSbit(p,[new Uint8Array(3).fill(bits)]):p);}return Uint8Array.from(Buffer.concat(frames));}
export const pngSbitWorkerGroups=[1,2,3,8,16].flatMap(threads=>[...new Set([0,1,2,threads,threads+1,2*threads,2*threads+1])].map(start=>({threads,start,name:'workers'+threads+' start'+start})));
