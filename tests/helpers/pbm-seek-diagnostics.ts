import {frameCrcChecksum} from '@edge-ffmpeg/containers';
import {createHash} from 'node:crypto';
import type {PbmCliCase} from './pbm-cli-cases.js';
const origins=new Map(Array.from({length:200},(_,i)=>[frameCrcChecksum(new Uint8Array(18).fill(i)),i]));
/** Only this input and exact command have the independently recorded 4/6
 * Native alternatives. A different payload, option or fixture keeps the strict
 * comparison. Both Native and Edge must belong to the discrete set, not 4..6. */
export function pbmSeekDiagnosticAlternatives(row:PbmCliCase):readonly number[]|null {
 if(row.name!=='PBM decode GAPS rawvideo xerrorfalse limitnull pbm seek pbm_pipe 0  -r,50,-t,0.12')return null;
 if(createHash('sha256').update(row.bytes).digest('hex')!=='7c40bc80b3c6259fed7bdcfae7d69c730479a388f2c86444cb7e61fc55e424ec')return null;
 if(JSON.stringify(row.before)!==JSON.stringify(['-f','pbm_pipe','-c:v','pbm','-ss','0'])||JSON.stringify(row.after)!==JSON.stringify(['-c:v','pbm','-bitexact','-f','rawvideo','-r','50','-t','0.12']))return null;
 return [4,6];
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
