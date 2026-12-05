// Development characterization inputs; expected values come only from Native.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {cases} from '../png-color/fixtures.mjs';
const table=readFileSync(new URL('../../../upstream/ffmpeg/libavcodec/options_table.h',import.meta.url),'utf8');
export const families=['color_primaries','color_trc','colorspace','color_range'];
const units={color_primaries:'color_primaries_type',color_trc:'color_trc_type',colorspace:'colorspace_type',color_range:'color_range_type'};
export const aliases=Object.fromEntries(families.map(family=>[family,table.split('\n').filter(line=>line.includes('AV_OPT_TYPE_CONST')&&line.includes('"'+units[family]+'"')).map(line=>/^\{"([^"]+)"/.exec(line)[1])]));
export const raw=Uint8Array.from({length:45},(_,i)=>((i%9/3|0)*37+(i/9|0)*53+(i%3)*47+13)&255);
export const plain=cases.find(row=>row.name==='plain').bytes;
export const rows=[];
const add=(name,kind,before,after,bytes=kind==='raw'?raw:plain)=>rows.push({id:createHash('sha256').update(name).digest('hex').slice(0,16),name,kind,before,after,bytes});
for(const family of families){
 const numbers=['-1','0','1','2','3','8','9','18','19','22','23','255','256','257','2147483647','2147483648'];
 const expressions=['0x8','010','8.5','8.4','1+7','bt709+1','max(1,8)','PI','inf','NaN','1e1',' 8 ','+8','8junk','0/0','3/2','2.5','1.5','default','min','max','none','all'];
 for(const kind of ['raw','png'])for(const position of ['input','output'])for(const value of [...new Set([...aliases[family],...numbers,...expressions])])add(`${kind}/${position}/${family}/${JSON.stringify(value)}`,kind,position==='input'?['-'+family,value]:[],position==='output'?['-'+family,value]:[]);
 for(const position of ['input','output'])for(const selector of [':v',':v:0',':0',':a',':v:1',':1',':V',':m:language:eng',':bogus'])add(`selector/${position}/${family}/${selector}`,'raw',position==='input'?['-'+family+selector,'1']:[],position==='output'?['-'+family+selector,'1']:[]);
 for(const position of ['input','output'])for(const options of [[['','bad'],['','1']],[['','1'],['','bad']],[[":v",'1'],['','2'],[':v','8']],[['','1'],[':v','2'],['','8']]]){const argv=options.flatMap(([selector,value])=>['-'+family+selector,value]);add(`dictionary/${position}/${family}/${JSON.stringify(options)}`,'raw',position==='input'?argv:[],position==='output'?argv:[]);}
 for(const tag of ['plain','srgb-2','gamma-100000','cicp-9-17-0','late-gamma'])for(const value of ['1','8','23','2147483647'])add(`priority/${tag}/${family}/${value}`,'png',['-'+family,value],[],cases.find(row=>row.name===tag).bytes);
}
for(const tag of ['plain','gamma-100000'])for(const family of families)for(const position of ['input','output'])for(const value of ['1','0','2147483647','bad'])add(`copy/${tag}/${position}/${family}/${value}`,'png',position==='input'?['-'+family,value]:[],['-c:v','copy',...(position==='output'?['-'+family,value]:[])],cases.find(row=>row.name===tag).bytes);
const combinations=[['-color_primaries','bt2020','-color_trc','smpte2084','-color_range','tv'],['-color_primaries','2147483647','-color_trc','13'],['-color_primaries','257','-color_trc','257'],['-color_range','3','-color_trc','linear'],['-colorspace','2147483647','-color_trc','linear']];
for(const [i,options]of combinations.entries())for(const position of ['input','output'])for(const kind of ['raw','png'])add(`combined/${kind}/${position}/${i}`,kind,position==='input'?options:[],position==='output'?options:[]);
for(const [pixelFormat,length]of [['gray',15],['yuv420p',27],['yuv444p',45]])for(const matrix of ['bt709','bt2020nc'])for(const colorRange of ['tv','pc'])add(`conversion/${pixelFormat}/${matrix}/${colorRange}`,'raw',['-pixel_format',pixelFormat,'-color_primaries','bt2020','-color_trc','smpte2084','-colorspace',matrix,'-color_range',colorRange],[],Uint8Array.from({length},(_,i)=>(i*37+23)&255));
for(const [i,after]of [['-color_range','tv'],['-color_range','pc'],['-color_trc','13'],['-color_primaries','1'],['-colorspace','bt709']].entries()){
 add(`cross/raw/${i}`,'raw',['-color_primaries','bt2020','-color_trc','smpte2084','-color_range','tv'],after);
 for(const tag of ['cicp-9-17-0','srgb-2'])add(`cross/${tag}/${i}`,'png',[],after,cases.find(row=>row.name===tag).bytes);
}
if(new Set(rows.map(row=>row.name)).size!==rows.length||new Set(rows.map(row=>row.id)).size!==rows.length)throw Error('Duplicate color-option characterization rows');
