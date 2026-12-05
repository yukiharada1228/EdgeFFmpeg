import {it,expect} from 'vitest';
import {videoFilterThreads} from '../../packages/avformat/src/video-filter-thread-options.js';
const option=(value:string)=>({name:'-filter_threads',value});
it('evaluates only the last filter thread string with the graph AVOption default',()=>{
 expect(videoFilterThreads([option('bogus'),option('2')],'darwin-arm64')).toBe(2);expect(videoFilterThreads([option('-1'),option('2.5')],'linux-x64')).toBe(2);
 for(const value of ['auto','default','none','min','0','0.5'])expect(videoFilterThreads([option(value)],'darwin-arm64')).toBe(16);expect(videoFilterThreads([option('1.5')],'darwin-arm64')).toBe(2);expect(videoFilterThreads([option('1+3')],'darwin-arm64')).toBe(4);
});
it('ignores unevaluated filter values during streamcopy',()=>{
 let reads=0;const ignored={name:'-filter_threads',get value():string{reads++;throw Error('ignored value read');}};
 expect(videoFilterThreads([ignored],'darwin-arm64',true)).toBe(16);expect(reads).toBe(0);
});
it('does not inspect overwritten values before evaluating a valid replacement',()=>{
 let reads=0;const ignored={name:'-filter_threads',get value():string{reads++;throw Error('overwritten value read');}};
 expect(videoFilterThreads([ignored,option('4')],'linux-x64')).toBe(4);expect(reads).toBe(0);
});
it('retains graph option syntax and range failures for the selected value',()=>{
 for(const [value,exitCode]of [['bogus',234],['-1',222],['2147483648',222],['all',222]] as const){let error:unknown;try{videoFilterThreads([option('1'),option(value)],'darwin-arm64');}catch(e){error=e;}expect(error).toMatchObject({exitCode});}
});
