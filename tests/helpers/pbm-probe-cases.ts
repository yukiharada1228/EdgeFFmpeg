import type {PbmCliCase} from './pbm-cli-cases.js';
import {pbmCase,pbmSizes} from './pbm-cases.js';
import {pbmAsciiStream} from './pbm-ascii-cases.js';
export {pbmCliTargets as pbmProbeTargets} from './pbm-cli-cases.js';
// CRLF consumes only CR after height: LF is the first raster byte. Exclude
// the generator's extra trailing byte when building exact stream packets.
export function pbmProbeCases(target:string):PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const mode of ['auto','pbm_pipe'])for(const ascii of [false,true])for(const format of ['rawvideo','framecrc'])cases.push({name:`probe PBM ${width}x${height} ${mode} ascii${ascii} ${target} ${format}`,bytes:ascii?pbmAsciiStream(width,height,1):Buffer.concat([pbmCase(width,height,0).data,pbmCase(width,height,2).data.subarray(0,-1)]),before:[...(mode==='auto'?[]:['-f','pbm_pipe']),'-framerate','30000/1001'],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export function pbmProbeCopyEncodeCases():PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const mode of ['auto','pbm_pipe'])for(const ascii of [false,true])for(const codec of ['copy','pbm'])for(const format of ['image2pipe','framecrc'])cases.push({name:`probe PBM ${width}x${height} ${mode} ascii${ascii} ${codec} ${format}`,bytes:ascii?pbmAsciiStream(width,height,2):pbmCase(width,height,0).data,before:mode==='auto'?[]:['-f','pbm_pipe'],after:['-c:v',codec,'-f',format]});return cases;
}
export function pbmExplicitHeaderCases():PbmCliCase[]{return [0,1,2,3,4,5,6].map(variant=>({name:`pbm_pipe header${variant}`,bytes:variant===2?pbmCase(9,9,variant).data.subarray(0,-1):pbmCase(9,9,variant).data,before:['-f','pbm_pipe'],after:['-c:v','rawvideo','-f','rawvideo']}));}
