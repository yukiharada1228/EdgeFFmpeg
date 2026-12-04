import {readFileSync} from 'node:fs';
if(process.env.EDGEFFMPEG_PNG_CANDIDATE!=='1')throw Error('Explicit Linux PNG candidate opt-in is required');
const files=JSON.parse(readFileSync(new URL('./comparison-files.json',import.meta.url)));
export default {test:{maxWorkers:1,include:files}};
