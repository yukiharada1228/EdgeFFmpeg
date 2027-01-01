// Re-extracts the FATE Monkey's Audio samples committed here (leading byte ranges of fate-suite/lossless-audio files).
//   rsync -a 'rsync://fate-suite.ffmpeg.org/fate-suite/lossless-audio/*.ape' <dir>/
//   node tests/fixtures/ape/fate/extract.mjs <dir>
// The FFmpeg FATE suite (https://fate-suite.ffmpeg.org) distributes these samples for testing FFmpeg; they are used
// here for the same purpose, unmodified except for the truncation below. Older Monkey's Audio versions (3.80-3.94) are
// only available this way: current encoders write file version 3990. Truncated files are valid Native inputs: the
// demuxer sizes the last frame from the file size and a short frame fails decoding exactly as Native fails it.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const here=import.meta.dirname,source=process.argv[2];
if(!source)throw new Error('usage: node extract.mjs <directory holding the fate-suite lossless-audio .ape files>');
// [committed name, fate-suite file, bytes kept (null: the whole file)]
const cuts=[
 ['mac380-c2000.ape','luckynight-mac380-c2000.ape',52000],
 ['mac380-c4000.ape','luckynight-mac380-c4000.ape',138300],
 ['mac388-c2000.ape','luckynight-mac388-c2000.ape',52000],
 ['mac388-c4000.ape','luckynight-mac388-c4000.ape',137300],
 ['mac389b1-c2000.ape','luckynight-mac389b1-c2000.ape',52000],
 ['mac391b1-c2000.ape','luckynight-mac391b1-c2000.ape',140400],
 ['mac394b1-c2000.ape','luckynight-mac394b1-c2000.ape',50000],
 ['mac394b1-c4000.ape','luckynight-mac394b1-c4000.ape',50000],
 ['nolegacy-cut.ape','NoLegacy-cut.ape',30000],
 ['24bit-interim-mono-continuation.ape','24bit-interim-mono-continuation.ape',null],
 ['24bit-interim-mono-fast.ape','24bit-interim-mono-fast.ape',null],
 ['24bit-interim-stereo.ape','24bit-interim-stereo.ape',null],
 ['sine-24bit-mono-mac1326-c5000.ape','sine-24bit-mono-mac1326-c5000.ape',null],
];
const files={};
for(const [name,original,bytes] of cuts){
 const whole=readFileSync(join(source,original)),kept=bytes===null?whole:whole.subarray(0,bytes);
 writeFileSync(join(here,name),kept);
 files[name]={source:`fate-suite/lossless-audio/${original}`,sourceSha256:createHash('sha256').update(whole).digest('hex'),bytes:kept.length,sha256:createHash('sha256').update(kept).digest('hex')};
}
writeFileSync(join(here,'manifest.json'),JSON.stringify({origin:'FFmpeg FATE suite (rsync://fate-suite.ffmpeg.org/fate-suite/), leading byte ranges',files},null,1)+'\n');
