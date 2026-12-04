import {resolve,dirname} from 'node:path';
import {readFileSync} from 'node:fs';
if(process.env.EDGEFFMPEG_PNG_DISCOVERY!=='1')throw Error('Linux PNG discovery requires explicit opt-in');
const root=process.cwd(),manifest=JSON.parse(readFileSync(resolve(root,'.github/png-linux-discovery.json'))),original=resolve(root,'tests/helpers/png-reference'),replacement=resolve(root,'tools/png-linux-discovery/reference.mjs');
export default {plugins:[{name:'audited-linux-png-discovery-only',enforce:'pre',resolveId(id,importer){const file=id.startsWith('.')&&importer?resolve(dirname(importer.split('?')[0]),id):id;return file===original+'.js'||file===original+'.ts'?replacement:null;}}],test:{maxWorkers:1,include:manifest.testFiles}};
