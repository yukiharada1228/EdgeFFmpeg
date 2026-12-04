import {readFileSync} from 'node:fs';
if(process.env.EDGEFFMPEG_PNG_SEEK_CANDIDATE!=='1')throw Error('Explicit Linux PNG seek candidate opt-in is required');
export default {test:{maxWorkers:1,testTimeout:30000,include:JSON.parse(readFileSync(new URL('./seek-files.json',import.meta.url)))}};
