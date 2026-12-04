import type {PbmCliCase} from './pbm-cli-cases.js';
const frame=(i:number)=>Buffer.concat([Buffer.from('P4\n9 3\n'),Buffer.alloc(6,(i*31)%256)]);
export function pbmCopyTimeBasicCases(format:string):PbmCliCase[]{
 const bytes=Buffer.concat(Array.from({length:8},(_,i)=>frame(i))),rows:PbmCliCase[]=[];
 for(const seek of [[],['-ss','-0.04'],['-ss','0'],['-ss','0.04']])for(const duration of [[],['-t','0'],['-t','0.001'],['-t','0.12']])for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])for(const after of [[],['-ss','0.019'],['-ss','0.04','-t','0.08'],['-frames:v','1']])rows.push({name:`PBM copy time ${format} ${seek.join(',')} ${duration.join(',')} ${timestamp.join(',')} ${after.join(',')}`,bytes,before:[...timestamp,'-f',format,'-c:v','pbm',...seek,...duration],after:['-c:v','copy',...after,'-bitexact','-f','framecrc']});
 return rows;
}
export function pbmCopyTimeCases(format:string,rate:string):PbmCliCase[]{
 const inputs={clean:Buffer.concat(Array.from({length:8},(_,i)=>frame(i))),damaged:Buffer.concat([frame(0),Buffer.from('xx'),frame(1),frame(2),frame(3)]),invalid:Buffer.from('P4\n9 3\n'),large:Buffer.concat(Array.from({length:400},(_,i)=>Buffer.concat([...(i===300?[Buffer.from('xx')]:[]),frame(i)])))},rows:PbmCliCase[]=[];
 for(const [kind,bytes]of Object.entries(inputs))for(const mux of ['framecrc','rawvideo','image2pipe'])for(const input of [[],['-ss','-0.04'],['-ss','0'],['-ss','0.04','-t','0.12']])for(const output of [[],['-ss','0.019','-t','0.08'],['-ss','0.1','-frames:v','1']])for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])rows.push({name:`PBM copy time ${format} ${rate} ${kind} ${mux} ${input.join(',')} ${output.join(',')} ${timestamp.join(',')}`,bytes,before:[...timestamp,'-f',format,'-c:v','pbm','-framerate',rate,...input],after:['-c:v','copy',...output,'-bitexact','-f',mux]});
 return rows;
}
