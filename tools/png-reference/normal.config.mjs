import {normalPartitionFromEnv} from './normal-shards.mjs';
import {readFileSync} from 'node:fs';
if(process.env.EDGEFFMPEG_PNG_NORMAL!=='1')throw Error('Explicit normal PNG integration-run opt-in is required');
export default {test:{maxWorkers:1,include:normalPartitionFromEnv(JSON.parse(readFileSync(new URL('./normal-files.json',import.meta.url)))).files}};
