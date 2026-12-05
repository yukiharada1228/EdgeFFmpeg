import {expect,it} from 'vitest';import {parseArgv} from '@edge-ffmpeg/cli';import {ResourceContext} from '@edge-ffmpeg/core';
import {compileFlacTransform,bindDecodedAudioTransform,executeDecodedAudioTransform} from '../../packages/avformat/src/flac-transform.js';
import type {DecodedAudioSource} from '../../packages/avformat/src/decoded-audio-source.js';
const output={format:'s16le' as const,codec:'pcm_s16le' as const};
it('retains the accepted filter request while awaiting source channel metadata',()=>{
 const command=parseArgv(['-i','/in','-af','aformat=sample_fmts=dbl,volume=0.7:precision=fixed','-ac','1','/out']),plan=compileFlacTransform(command,output,true)!;
 command.outputs[0]!.options.find(option=>option.name==='-af')!.value='unimplemented_after_provider_callback';
 expect(()=>bindDecodedAudioTransform(plan,output,2)).not.toThrow();expect(plan.filterDescription).toBe('aformat=sample_fmts=dbl,volume=0.7:precision=fixed');
});
it('rejects changed channel metadata before counting or opening output and closes the source',async()=>{
 const controller=new AbortController(),budget={maxResidentBytes:4096,maxBufferBytes:512,maxPendingPackets:4,maxCpuTimeMs:10000},resources=new ResourceContext(budget,controller.signal),plan=bindDecodedAudioTransform(compileFlacTransform(parseArgv(['-i','/in','-ac','1','/out']),output,true)!,output,2);
 const metadata={channels:1,sampleRate:8000,bitsPerSample:16,totalSamples:8n,maxBlockSamples:8,channelLayout:'mono',channelMask:4n,sampleFormat:'s16p' as const,timeBase:{num:1n,den:8000n}};let closed=0,opened=0,read=0;
 const source:DecodedAudioSource={metadata,[Symbol.asyncIterator](){return this;},async prepare(){return metadata;},async next(){read++;throw Error('Unexpected count read');},async close(){closed++;}};
 await expect(executeDecodedAudioTransform({size:1n,async readAt(){return new Uint8Array([0]);}},{signal:controller.signal,budget,filesystem:{async openRead(){throw Error('Unexpected source open');},async openWrite(){opened++;throw Error('Unexpected output open');}}},resources,{label:'test',createSource:()=>source},plan,output,{input:'/in',output:'/out'},{frameLimit:null,overwrite:true,noOverwrite:false,bitexact:false})).rejects.toMatchObject({code:'invalid-data'});
 expect({closed,opened,read}).toEqual({closed:1,opened:0,read:0});expect(resources.allocatedBytes).toBe(0);
});
