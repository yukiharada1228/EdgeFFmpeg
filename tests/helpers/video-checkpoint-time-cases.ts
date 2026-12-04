import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import {videoPipelineLimits} from './video-pipeline-cases.js';
import type {VideoCheckpointCliCase} from './video-checkpoint-command-cases.js';
export const videoTimeSelections=[
 {name:'input seek',before:['-ss','0.08'],after:[]},
 {name:'output seek with two stateful scalers',before:[],after:['-ss','0.08']},
 {name:'combined fractional seeks',before:['-ss','0.06'],after:['-ss','0.06']},
 {name:'input duration',before:['-t','0.12'],after:[]},
 {name:'output duration',before:[],after:['-t','0.12']},
 {name:'input stop',before:['-to','0.2','-ss','0.08'],after:[]},
 {name:'output stop',before:[],after:['-to','0.2','-ss','0.08']},
 {name:'input duration overrides stop',before:['-t','0.32','-to','0.12'],after:[]},
 {name:'output duration overrides stop',before:[],after:['-t','0.12','-to','0.32']},
 {name:'frame limit',before:[],after:['-frames:v','2']},
 {name:'zero frame limit',before:[],after:['-frames:v','0']},
 {name:'zero output duration',before:[],after:['-t','0']},
 {name:'zero input duration',before:['-t','0'],after:[]},
 {name:'input half-frame seek',before:['-ss','0.02'],after:[]},
 {name:'output half-frame seek',before:[],after:['-ss','0.02']},
 {name:'negative input seek',before:['-ss','-0.04'],after:[]},
 {name:'negative output seek',before:[],after:['-ss','-0.04']},
 {name:'copyts input seek',before:['-ss','0.08'],after:[],global:['-copyts']},
 {name:'copyts combined seeks',before:['-ss','0.08'],after:['-ss','0.04'],global:['-copyts']},
 {name:'input seek beyond eof',before:['-ss','10'],after:[]},
 {name:'output seek beyond eof',before:[],after:['-ss','10']},
 {name:'forced decoder clock',before:['-r:v','30000/1001','-ss','0.08'],after:['-t','0.12']},
 {name:'positive sub-frame input duration',before:['-t','0.000001'],after:[]},
 {name:'positive sub-frame output duration',before:[],after:['-t','0.000001']},
 {name:'wide output timestamps',before:[],after:['-ss','-399999999.96']},
];
export function videoCheckpointTimeCases(source:string,pbm=false,rate='25'):VideoCheckpointCliCase[]{const bytes=Buffer.concat(Array.from({length:24},(_,i)=>Buffer.from(pngEncoderWire(pngEncoderFrame(source,9,9,false,i))))),rows:VideoCheckpointCliCase[]=[];
 for(const [index,selection]of videoTimeSelections.entries())for(const scalar of [false,true])for(const format of ['rawvideo','framecrc','image2pipe']){const filter=index===1&&!pbm?'scale=7:11,format=rgb8,format=gray,scale=9:5,format=bgr4_byte':index%2?'hflip':'scale=7:11',target=pbm?'monow':index%2?'bgr4_byte':'rgb8';rows.push({name:`timed ${pbm?'PBM ':''}${source} ${selection.name} scalar${scalar} ${format}`,bytes,argv:['-hide_banner',...('global'in selection?selection.global!:[]),...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-s','9x9','-pix_fmt',source,'-framerate',rate,...selection.before,'-i','/input/media',...selection.after,'-vf',filter,'-pix_fmt',target,'-c:v',pbm?'pbm':'rawvideo',...(index%2?['-bitexact']:[]),'-f',format,'/output/media'],options:{unitFrames:index%3+1,limits:videoPipelineLimits,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'}});}
 return rows;}
export function videoTimeHistoryCliCases(source:string):VideoCheckpointCliCase[]{const rows=videoCheckpointTimeCases(source).filter(row=>!row.name.endsWith('image2pipe')),automatic=rows.filter(row=>row.name.includes(' output seek with two stateful scalers ')).map(row=>{const argv=[...row.argv],at=argv.indexOf('-vf');argv.splice(at,2);return {...row,name:row.name+' automatic conversion',argv};});return [...rows,...automatic,...automatic.map(row=>({...row,name:row.name+' and size',argv:[...row.argv.slice(0,-1),'-s','7x11',row.argv.at(-1)!]}))];}
