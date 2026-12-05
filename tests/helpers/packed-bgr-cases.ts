import {packedRgbCases as little} from './packed-rgb-output-cases.js';
import {packedRgbCases as big} from './packed-rgb-endian-cases.js';
const packed=(name:string)=>/^rgb(444|555|565)(le|be)$/.test(name);
export const packedRgbCases=[...little,...big].filter(row=>!row.name.startsWith('operator/')).flatMap(row=>{
 const [source,target]=row.name.split('/');
 return [1,2,3].filter(mask=>(!(mask&1)||packed(source!))&&(!(mask&2)||packed(target!))).map(mask=>{
 const from=mask&1?source!.replace('rgb','bgr'):source!,to=mask&2?target!.replace('rgb','bgr'):target!;
 return {...row,name:row.name.replace(`${source}/${target}/`,`${from}/${to}/`),before:row.before.map(arg=>arg===source?from:arg),after:row.after.map(arg=>arg===target?to:arg)};
 });
});
