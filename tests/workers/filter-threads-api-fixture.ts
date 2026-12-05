import {runThreadApi} from '../helpers/filter-thread-api.js';
import type {ThreadApiRow} from '../helpers/filter-thread-api.js';
export default {async fetch(request:Request){const row=await request.json() as Omit<ThreadApiRow,'bytes'>&{bytes:number[]};return new Response(await runThreadApi({...row,bytes:Uint8Array.from(row.bytes)}));}};
