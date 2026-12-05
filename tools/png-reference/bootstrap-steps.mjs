import {resolve} from 'node:path';
import {hasPngSeekReference} from './seek.mjs';
import {hasPngFilterReference} from './filter.mjs';
/** Optional profiles enter normal bootstrap only after platform pin review. */
export function pngBootstrapSteps(root=process.cwd()){
 return ['png-reference',...(hasPngSeekReference(root)?['png-seek-reference']:[]),...(hasPngFilterReference(root)?['png-filter-reference']:[])];
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename))process.stdout.write(pngBootstrapSteps().join(',')+'\n');
