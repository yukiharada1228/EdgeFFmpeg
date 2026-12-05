import {rows} from '../../tools/differential-runner/png-icc/fixtures.mjs';
import {iccCheckpointFilters} from './png-icc-checkpoint.js';
export const iccCheckpointCases=rows.filter(row=>row.name.startsWith('sequence-')&&(row.threads===1||row.name==='sequence-rotating/t3'||row.name==='sequence-rotating/t16')).flatMap(row=>iccCheckpointFilters.map(filter=>({...row,filter,name:row.name+' '+filter})));
