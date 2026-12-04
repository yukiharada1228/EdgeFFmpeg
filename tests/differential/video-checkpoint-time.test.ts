import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {planVideoCheckpointCommand,createVideoCheckpointPipeline} from '@edge-ffmpeg/avformat';
import {lowColorSources} from '../helpers/video-checkpoint-command-cases.js';
import type {VideoCheckpointCliCase} from '../helpers/video-checkpoint-command-cases.js';
import {videoCheckpointTimeCases} from '../helpers/video-checkpoint-time-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(rows:VideoCheckpointCliCase[]){for(const row of rows){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.argv.map(arg=>arg==='/input/media'?'pipe:0':arg==='/output/media'?'pipe:1':arg)],{input:row.bytes,timeout:5000,maxBuffer:2097152});expect(native.status,row.name+String(native.stderr)).toBe(0);let reads=0;const input={size:BigInt(row.bytes.length),async readAt(at:bigint,length:number){reads++;return row.bytes.slice(Number(at),Number(at)+Math.min(length,19));}},plan=planVideoCheckpointCommand(row.argv,input,row.options);expect(reads).toBe(0);const pipeline=createVideoCheckpointPipeline(plan.config,input),chunks:Uint8Array[]=[];let state=await pipeline.create(),head={revision:0,inputPosition:'0',outputPosition:'0'};expect(pipeline.verify(state,head),row.name).toBe(true);
 do{const unit=await pipeline.process(state,head);if(unit.output)chunks.push(unit.output);head={revision:head.revision+1,inputPosition:unit.inputPosition,outputPosition:String(BigInt(head.outputPosition)+BigInt(unit.output?.length??0))};expect(pipeline.verify(state,head),row.name).toBe(true);const snapshot=pipeline.serialize(state);expect(snapshot.length).toBeLessThanOrEqual(plan.pipeline.stateBytes);pipeline.dispose(state);state=await pipeline.restore(snapshot,head);snapshot.fill(0);}while(!state.finished);
 const final=pipeline.serialize(state);await pipeline.validateFinal(final,BigInt(head.outputPosition));expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);expect(head.outputPosition).toBe(String(plan.pipeline.outputBytes));expect(head.revision).toBe(plan.pipeline.units);pipeline.dispose(state);}return rows.length;}
it.each(lowColorSources)('preserves Native video time selection and filter history through checkpoints from %s',async source=>{expect(await compare(videoCheckpointTimeCases(source))).toBe(150);});
it.each(['gray','rgb24','monow'])('preserves Native PBM time selection through checkpoints from %s',async source=>{expect(await compare(videoCheckpointTimeCases(source,true))).toBe(150);});

it.each(['30000/1001','7/3','1000'])('preserves Native time boundaries and empty clocks at rate %s',async rate=>{for(const source of ['gray','rgb24','monow'])expect(await compare(videoCheckpointTimeCases(source,false,rate))).toBe(150);});
