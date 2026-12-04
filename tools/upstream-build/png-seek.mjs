import {pngSeekFlags,hasPngSeekReference,verifyPngSeekReference} from '../png-reference/seek.mjs';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
if(process.platform==='linux'){
 const root=resolve(import.meta.dirname,'../..'),args=process.argv.slice(2);if(args.some(arg=>arg!=='--record-existing'))throw Error('Unsupported PNG seek build option');if(!hasPngSeekReference(root))throw Error('No reviewed Linux PNG seek pin; candidate builds use the separate CI recipe');
 if(!args.includes('--record-existing'))execFileSync(process.execPath,[resolve(root,'tools/upstream-build/png-seek-linux.mjs')],{cwd:root,stdio:'inherit'});verifyPngSeekReference(root);process.exit(0);
}
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('PNG seek oracle currently requires separately reviewed Darwin arm64 build; Linux recipe/pin is pending');
const root=resolve(import.meta.dirname,'../..'),source=resolve(root,'upstream/ffmpeg'),build=resolve(root,'.build/png-seek-reference'),lock=JSON.parse(readFileSync(resolve(root,'compat/upstream.lock.json'))),flags=pngSeekFlags;
if(process.argv.slice(2).some(arg=>arg!=='--record-existing'))throw Error('Unsupported PNG seek oracle build option');
const run=(file,args,cwd=build)=>execFileSync(file,args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024}),hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('PNG reference requires clean pinned upstream');
mkdirSync(build,{recursive:true});
if(!process.argv.includes('--record-existing')){execFileSync(resolve(source,'configure'),flags,{cwd:build,stdio:'inherit'});execFileSync('make',['-j4'],{cwd:build,stdio:'inherit'});}
const configuration=readFileSync(resolve(build,'config.h'),'utf8');if(!configuration.includes('"'+flags.join(' ')+'"'))throw Error('PNG reference configuration differs');
writeFileSync(resolve(build,'zlib-version.c'),'#include <stdio.h>\n#include <zlib.h>\nint main(void){puts(ZLIB_VERSION);puts(zlibVersion());return 0;}\n');
run('cc',[resolve(build,'zlib-version.c'),'-lz','-o',resolve(build,'zlib-version')]);
const sdk=process.platform==='darwin'?run('xcrun',['--show-sdk-path']).trim():null,sdkZlib=sdk?resolve(sdk,'usr/lib/libz.tbd'):null;
const metadata={schemaVersion:1,purpose:'Auxiliary PNG seek oracle; existing references are unchanged',commit:lock.commit,platform:process.platform,arch:process.arch,flags,compiler:run('cc',['--version']),osBuild:process.platform==='darwin'?run('sw_vers',['-buildVersion']).trim():run('uname',['-r']).trim(),sdkZlib:sdkZlib?{path:sdkZlib,sha256:hash(sdkZlib)}:null,zlib:run(resolve(build,'zlib-version'),[]).trim().split('\n'),artifacts:Object.fromEntries(['ffmpeg','ffprobe','zlib-version'].map(name=>[name,hash(resolve(build,name))])),version:run(resolve(build,'ffmpeg'),['-version']),reproducibleToolchainPinned:false};
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('Pinned upstream changed during PNG seek build');
if(!/^ D\s+png_pipe\s/m.test(run(resolve(build,'ffmpeg'),['-hide_banner','-demuxers'])))throw Error('PNG seek build lacks actual png_pipe demuxer');
writeFileSync(resolve(build,'build-metadata.json'),JSON.stringify(metadata,null,2)+'\n');console.log(JSON.stringify(metadata,null,2));
