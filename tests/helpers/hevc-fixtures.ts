import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
/** The HEVC fixture names after checking every file against tests/fixtures/hevc/manifest.json. */
export function loadHevcFixtures():string[]{
  const root='tests/fixtures/hevc',manifest=JSON.parse(readFileSync(`${root}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string}>};
  for(const [name,entry]of Object.entries(manifest.files)){
    const bytes=readFileSync(`${root}/${name}`);
    if(bytes.length!==entry.bytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw new Error(`HEVC fixture changed: ${name}`);
  }
  return Object.keys(manifest.files);
}
export const hevcFixture=(name:string)=>new Uint8Array(readFileSync(`tests/fixtures/hevc/${name}`));
