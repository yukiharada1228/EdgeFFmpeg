// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared plumbing of stateful framesync joins (psnr, ssim) across the graph, stream, actor and timed executors.
import type {VideoFilterReport} from './video-ops/descriptor.js';
/** Plan-time validation report: joinInstance runs its configuration checks (geometry, options) without side effects. */
export const dryJoinReport:VideoFilterReport=Object.freeze({log(){},openStats:()=>()=>{}});
/** Counts, per node, how many times the replay executor opens its flow: one per path to an external output. */
export function replayOpenCounts(nodes:number,edges:readonly {readonly from:{readonly node:number};readonly to:{readonly node:number}}[],outputs:readonly {readonly node:number}[]):readonly number[]{
 const memo=new Map<number,number>(),visiting=new Set<number>();
 const count=(node:number):number=>{const known=memo.get(node);if(known!==undefined)return known;if(visiting.has(node))throw new Error('Cyclic replay graph');visiting.add(node);let total=outputs.filter(output=>output.node===node).length;for(const edge of edges)if(edge.from.node===node)total+=count(edge.to.node);visiting.delete(node);memo.set(node,total);return total;};
 return Array.from({length:nodes},(_,node)=>count(node));
}
