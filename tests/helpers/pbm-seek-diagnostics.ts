import {frameCrcChecksum} from '@edge-ffmpeg/containers';
import type {PbmCliCase} from './pbm-cli-cases.js';
const origins=new Map(Array.from({length:200},(_,i)=>[frameCrcChecksum(new Uint8Array(18).fill(i)),i]));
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
