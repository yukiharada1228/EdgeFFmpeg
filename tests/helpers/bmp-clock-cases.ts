import {bmpOutputSeekCases} from './bmp-thread-cases.js';
import type {BmpThreadCase} from './bmp-thread-cases.js';
const profiles=[['-r','12'],['-r','50'],['-r','30000/1001'],['-fpsmax','12'],['-fps_mode','passthrough'],['-fps_mode','cfr'],['-fps_mode','vfr'],['-enc_time_base','1/1000'],['-enc_time_base','filter'],['-r','50','-enc_time_base','1/1000'],['-fpsmax','12','-fps_mode','vfr'],['-r','12','-fpsmax','50'],['-r:a','invalid'],['-r:v','12','-r:v:0','30'],['-fps_mode','invalid'],['-r','0'],['-enc_time_base','invalid']];
const bases=bmpOutputSeekCases.filter(row=>row.name.endsWith('/limitnull')&&['0','0.06','100','-0.04'].some(seek=>row.name.includes('/'+seek+'/')));
export const bmpClockCases:BmpThreadCase[]=bases.flatMap(row=>profiles.map((options,index)=>({...row,name:'clock/'+index+'/'+row.name,after:[...row.after,...options]})));
bmpClockCases.push(...bmpClockCases.filter(row=>/\/seek\/(?:25|30000\/1001)\/0\//.test(row.name)).map(row=>({...row,name:'no-seek/'+row.name,after:row.after.slice(2)})));

bmpClockCases.push(...bmpClockCases.filter(row=>row.name.startsWith('clock/1/')).flatMap(row=>['0','1','3'].map(count=>({...row,name:'limit/'+count+'/'+row.name,after:[...row.after,'-frames:v',count]}))));

const composed=bmpClockCases.filter(row=>/^clock\/(?:1|9)\//.test(row.name)&&/\/seek\/(?:25|30000\/1001)\/(?:0|0.06)\//.test(row.name));
bmpClockCases.push(...composed.map(row=>({...row,name:'filtered/'+row.name,after:[...row.after,'-vf','hflip,scale=5:7']})));
bmpClockCases.push(...composed.flatMap(row=>['0','0.04','-0.04'].map(seek=>({...row,name:'input/'+seek+'/'+row.name,before:[...row.before.map(value=>value==='image2pipe'?'bmp_pipe':value),'-ss',seek]}))));

bmpClockCases.push(...composed.map(row=>({...row,name:'duration/'+row.name,after:[...row.after,'-t','0.06']})));

bmpClockCases.push(...composed.flatMap(row=>['0','0.001'].map(duration=>({...row,name:'short-duration/'+duration+'/'+row.name,after:[...row.after,'-t',duration]}))));
