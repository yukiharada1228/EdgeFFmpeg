import {packedRgbCases as seeds} from './packed-rgb-output-cases.js';
const packed=(name:string)=>/^rgb(444|555|565)le$/.test(name);
export const packedRgbCases=seeds.filter(row=>!row.name.startsWith('operator/')).flatMap(row=>{
 const [source,target]=row.name.split('/');
 return [1,2,3].filter(mask=>(!(mask&1)||packed(source!))&&(!(mask&2)||packed(target!))).map(mask=>{
 const from=mask&1?source!.replace('le','be'):source!,to=mask&2?target!.replace('le','be'):target!,bytes=row.bytes.slice();
 if(mask&1)for(let i=0;i<bytes.length;i+=2){const a=bytes[i]!;bytes[i]=bytes[i+1]!;bytes[i+1]=a;}
 return {...row,name:row.name.replace(`${source}/${target}/`,`${from}/${to}/`),bytes,before:row.before.map(arg=>arg===source?from:arg),after:row.after.map(arg=>arg===target?to:arg)};
 });
});
