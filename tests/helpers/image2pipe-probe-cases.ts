import {pngIccInputSeekCases} from './png-icc-cli-cases.js';
import {rows} from '../../tools/differential-runner/png-icc/fixtures.mjs';
import {encodeQoi,encodeBmp} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiOptions} from './qoi-cases.js';
import {pbmCase} from './pbm-cases.js';
export const pngIccAutomaticCases=[...pngIccInputSeekCases.filter(value=>value.row.before.includes('image2pipe')),...rows.filter(row=>['icc-srgb-gamma','icc-cicp','empty-srgb-gamma','name-length79'].includes(row.name)).map(row=>({row,selection:[]})),...['rgb24','rgba'].flatMap(pixel=>['ramp','palette'].map(pattern=>({row:{name:`QOI/${pixel}/${pattern}`,bytes:encodeQoi(qoiFrame(pixel as 'rgb24'|'rgba',3,5,pattern),qoiOptions).data,threads:1,before:[],after:['-c:v','qoi']},selection:[]}))),...[0,1,2,4].map(variant=>({row:{name:'PBM/variant'+variant,bytes:pbmCase(3,5,variant).data,threads:1,before:[],after:['-c:v','pbm']},selection:[]}))];

pngIccAutomaticCases.push({row:{name:'BMP/default',bytes:encodeBmp({...qoiFrame('rgb24',3,5,'ramp'),pixelFormat:'bgr24'},qoiOptions).data,threads:1,before:[],after:['-c:v','bmp']},selection:[]});
