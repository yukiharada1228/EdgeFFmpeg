import {bmpColorInput} from './bmp-color-cases.js';
const good=bmpColorInput('bgr24',3,5),policies=[[],['-xerror'],['-noxerror'],['-max_error_rate','0'],['-max_error_rate','1']],profiles=[[],['-vf','scale=7:9'],['-r','50'],['-frames:v','0']];
export const bmpInitialErrorCases=['depth','width','compression','offset'].flatMap(mutation=>[1,3].flatMap(errors=>[0,1,4].flatMap(valid=>policies.flatMap((policy,pi)=>['rawvideo','bmp','copy'].flatMap(outputCodec=>profiles.flatMap((profile,fi)=>['framecrc','image2pipe'].map(format=>{const bad=good.slice(),view=new DataView(bad.buffer);if(mutation==='depth')view.setUint16(28,3,true);else if(mutation==='width')view.setInt32(18,0,true);else if(mutation==='compression')view.setUint32(30,999,true);else view.setUint32(10,bad.length+1,true);return {name:`${mutation}/${errors}/${valid}/${pi}/${outputCodec}/${fi}/${format}`,codec:'bmp',outputCodec,bytes:Uint8Array.from(Buffer.concat([...Array.from({length:errors},()=>bad),...Array.from({length:valid},()=>good)])),before:[...policy,'-f','image2pipe','-c:v','bmp'],after:['-c:v',outputCodec,...profile,'-f',format]};})))))));
const seeds=bmpInitialErrorCases.filter(row=>row.name.startsWith('depth/')&&row.name.split('/')[2]==='4'&&row.name.split('/')[5]==='0');
bmpInitialErrorCases.push(...seeds.flatMap(row=>[
 {name:'input-rate',before:['-r','50'],after:[]},
 {name:'input-duration',before:['-t','0.08'],after:[]},
 {name:'output-seek',before:[],after:['-ss','0.04','-t','0.08']},
 {name:'input-seek-zero',before:['-ss','0'],after:[]}
].map(spec=>({...row,name:`${spec.name}/${row.name}`,before:[...row.before,...spec.before],after:[...row.after,...spec.after]}))));
