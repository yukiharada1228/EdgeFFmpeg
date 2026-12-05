import {rows} from '../../tools/differential-runner/png-icc/fixtures.mjs';
export const pngIccCliCases=[...rows.map(row=>({row,selection:[] as string[]})),...rows.filter(row=>row.name.startsWith('sequence-')||['icc-srgb-gamma','empty-srgb-gamma','icc-cicp'].includes(row.name)).flatMap(row=>[['-vf','null'],['-vf','scale=7:9'],['-vf','format=rgb24'],['-vf','scale=7:9,format=pal8'],['-vf','select=not(mod(n\\,3))'],['-ss','0.08','-frames:v','4']].map(selection=>({row,selection})))];

pngIccCliCases.push(...rows.filter(row=>['icc-srgb-gamma','empty-srgb-gamma','icc-cicp'].includes(row.name)).flatMap(row=>[[2,2],[9,16]].map(seed=>({row:{...row,name:row.name+'/input-seed'+seed.join('-'),before:[...row.before,'-color_primaries',String(seed[0]),'-color_trc',String(seed[1])]},selection:[]}))));
