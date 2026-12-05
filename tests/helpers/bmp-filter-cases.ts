import {bmpColorSources,bmpColorInput} from './bmp-color-cases.js';
import type {BmpThreadCase} from './bmp-thread-cases.js';
const filters=[['null'],['hflip'],['vflip'],['transpose=1'],['negate'],['scale=5:7'],['format=gray'],['format=yuv420p'],['scale=5:7,format=yuv420p'],['format=pal8'],['scale=5:7,hflip,negate'],['hflip','7x3']] as const;
export const bmpFilterCases:BmpThreadCase[]=bmpColorSources.flatMap(source=>filters.flatMap(([filter,size])=>['raw-default','raw-rgb24','bmp'].flatMap(output=>['framecrc','wire'].flatMap(format=>['none','output','input'].map(trim=>({name:`filter/${source}/${filter}/${size??'none'}/${output}/${format}/${trim}`,before:['-cpuflags','0','-f','bmp_pipe','-c:v','bmp',...(trim==='input'?['-ss','0']:[])],after:[...(trim==='output'?['-ss','0.04']:[]),'-vf',filter,...(size?['-s',size]:[]),'-c:v',output==='bmp'?'bmp':'rawvideo',...(output==='raw-rgb24'?['-pix_fmt','rgb24']:[]),'-f',format==='framecrc'?'framecrc':output==='bmp'?'image2pipe':'rawvideo'],bytes:Buffer.concat(Array.from({length:5},()=>bmpColorInput(source,3,5)))}))))));

bmpFilterCases.push(...bmpFilterCases.filter(row=>row.name.includes('/raw-rgb24/')&&row.name.endsWith('/none')).flatMap(row=>['bgr0','rgb0','0rgb','0bgr'].map(pixel=>({...row,name:'padded-target/'+pixel+'/'+row.name,after:row.after.map(value=>value==='rgb24'?pixel:value)}))));

const control=bmpFilterCases[0]!;
bmpFilterCases.push(...[['-vf','scale=bad'],['-vf','hflip=unknown=1'],['-s','bad'],['-vf','null','-c:v','copy']].map((tail,index)=>({...control,name:'invalid-filter/'+index,after:['-c:v','bmp','-f','image2pipe',...tail]})));

bmpFilterCases.push(...bmpFilterCases.filter(row=>!row.name.startsWith('invalid-filter/')&&row.name.endsWith('/none')&&['bgra','bgr0'].some(source=>row.name.includes('/filter/'+source+'/')||row.name.startsWith('filter/'+source+'/'))&&['/null/','/scale=5:7/','/format=yuv420p/'].some(filter=>row.name.includes(filter))).flatMap(row=>[[1,1],[4,4],[8,6],[4,5],[16,4]].map(([width,height])=>({...row,name:`geometry/${width}x${height}/`+row.name,bytes:Buffer.concat(Array.from({length:5},()=>bmpColorInput(row.name.includes('/bgr0/')?'bgr0':'bgra',width!,height!)))}))));
bmpFilterCases.push(...bmpFilterCases.filter(row=>!row.name.startsWith('invalid-filter/')).map(row=>({...row,name:'host/'+row.name,before:row.before.slice(2)})));
