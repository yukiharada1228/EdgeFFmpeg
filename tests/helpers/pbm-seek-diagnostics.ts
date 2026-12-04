import {frameCrcChecksum} from '@edge-ffmpeg/containers';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {PbmCliCase} from './pbm-cli-cases.js';
const origins=new Map(Array.from({length:200},(_,i)=>[frameCrcChecksum(new Uint8Array(18).fill(i)),i]));
interface RecordedAlternatives {name:string;inputSha256:string;before:string[];after:string[];allowedErrors:number[]}
const catalogue=(JSON.parse(readFileSync(new URL('../../compat/known-differences/pbm-native-stop-diagnostics.json',import.meta.url),'utf8')) as {gapsStopCounterCases:RecordedAlternatives[]}).gapsStopCounterCases,alternativesByName=new Map(catalogue.map(row=>[row.name,row]));
/** Only independently recorded tuples qualify. Different payloads or options
 * retain strict counts; a discrete set never admits intermediate values. */
export function pbmSeekDiagnosticAlternatives(row:PbmCliCase):readonly number[]|null {
 const recorded=alternativesByName.get(row.name);if(!recorded)return null;
 if(createHash('sha256').update(row.bytes).digest('hex')!==recorded.inputSha256||JSON.stringify(row.before)!==JSON.stringify(recorded.before)||JSON.stringify(row.after)!==JSON.stringify(recorded.after))return null;
 return Object.freeze([...recorded.allowedErrors]);
}
/** One bad packet; only the asynchronous, bounded post-stop tail may omit it.
 * Required source packets and packets outside both two-frame queues plus three
 * active stages retain exact counts. Bytes and exit codes are always exact. */
export function pbmSeekDiagnosticRange(row:PbmCliCase,output:Uint8Array):readonly [number,number]|null {
 if(!row.name.startsWith('PBM native stop credit '))return null;
 const bad=Number(/ bad(\d+) /.exec(row.name)![1]),format=row.before[row.before.indexOf('-f')+1],seek=row.before[row.before.indexOf('-ss')+1],first=seek==='0'?(format==='image2pipe'?2:0):1;
 let last=first;for(const line of new TextDecoder().decode(output).split('\n'))if(line.startsWith('0,')){const checksum=Number.parseInt(line.split(',').at(-1)!.trim().slice(2),16),origin=origins.get(checksum);if(origin===undefined)throw Error('Unknown Native stop-credit payload');last=Math.max(last,origin);}
 if(bad===first||last>bad)return [1,1];
 const frameQueue=2,activeStages=3;return bad>last+2*frameQueue+activeStages?[0,0]:[0,1];
}
