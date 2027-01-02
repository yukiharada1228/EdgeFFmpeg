import {aemphasisCurve} from './aemphasis.js';
import {deesserConstants} from './deesser.js';
import {stereotoolsPhase} from './stereotools.js';
/** Sample rates whose aemphasis coefficients are tabulated. */
export const aemphasisSampleRates:readonly number[]=Object.freeze([8000,11025,12000,16000,22050,24000,32000,44100,48000,64000,88200,96000,176400,192000]);
/** The option values with tabulated libm results: stereotools phase at every whole degree, deesser i and m on a 0.01 grid, and
 * every aemphasis type and mode at aemphasisSampleRates. Every other value of these options is refused before output. */
export function referenceLibmDomain():void{
  for(let degree=0;degree<=360;degree++)stereotoolsPhase({phase:degree});
  for(let k=0;k<=100;k++)for(const rate of [44100])deesserConstants({intensity:k/100,max:k/100,frequency:0.5},rate);
  for(const rate of aemphasisSampleRates)for(let type=0;type<=8;type++)for(const mode of [0,1])aemphasisCurve({type,mode},rate);
}
