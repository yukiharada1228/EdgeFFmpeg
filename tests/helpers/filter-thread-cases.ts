import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export const threadCliCases=['yuv420p','yuva420p','yuv422p'].flatMap(source=>['rgb444le','rgb444be','bgr444le','bgr444be'].flatMap(target=>[[8,6],[16,16],[16,18],[16,32]].flatMap(([width,height],geometry)=>[1,2,4,16].flatMap(threads=>[false,true].flatMap(scalar=>['null','hflip',`scale=${width}:${height}`,`format=${target},hflip`].flatMap((filter,stage)=>['rawvideo','bmp'].flatMap(codec=>['framecrc','image2pipe'].map(format=>{
 const one=pngEncoderWire(pngEncoderFrame(source,width!,height!));
 return {name:`${source}/${target}/${geometry}/${threads}/${scalar}/${stage}/${codec}/${format}`,bytes:Uint8Array.from([...one,...one]),before:['-filter_threads',String(threads),...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-vf',filter,'-c:v',codec,'-pix_fmt',target,'-f',format]};
}))))))));
export interface ThreadApiCase {name:string;source:string;target:string;threads:number;scalar:boolean;engine:string;width:number;height:number;description?:string}
export const threadApiCases:ThreadApiCase[]=['yuv420p','yuva420p','yuv422p'].flatMap(source=>['rgb444le','rgb444be','bgr444le','bgr444be'].flatMap(target=>[1,2,4,16].flatMap(threads=>[false,true].flatMap(scalar=>['linear','batch','replay','actor','dynamic'].map(engine=>({name:`${source}/${target}/${threads}/${scalar}/${engine}`,source,target,threads,scalar,engine,width:16,height:18}))))));

const otherPacked=['rgb555le','rgb555be','rgb565le','rgb565be','bgr555le','bgr555be','bgr565le','bgr565be'];
threadApiCases.push(...otherPacked.flatMap(target=>[1,16].flatMap(threads=>[false,true].flatMap(scalar=>['linear','batch','replay','actor','dynamic'].map(engine=>({name:`other/yuv420p/${target}/${threads}/${scalar}/${engine}`,source:'yuv420p',target,threads,scalar,engine,width:16,height:18}))))));
threadApiCases.push(...['rgb444le','rgb444be','bgr444le','bgr444be',...otherPacked].flatMap(source=>['batch','replay','actor'].map(engine=>({name:`branch/${source}/${engine}`,source,target:source,threads:16,scalar:true,engine,width:16,height:18,description:'split[x][y];[x][y]hstack'}))));
