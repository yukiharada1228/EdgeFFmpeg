import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {localReferenceIdentity} from '../reference-identity.mjs';
const identity=localReferenceIdentity(),hash=bytes=>createHash('sha256').update(bytes).digest('hex'),fileHash=file=>hash(readFileSync(file)),reference=resolve('.build/reference'),directory=resolve('.build/pbm-whole-packet-oracle'),source=resolve(import.meta.dirname,'oracle.c'),compiler=process.env.CC||'cc';
const libraries={};for(const name of ['libavformat','libavcodec','libswresample','libavutil']){const file=resolve(reference,name,name+'.a'),digest=fileHash(file);if(digest!==identity.libraries[name+'/'+name+'.a'])throw Error('Unpinned Native library '+name);libraries[file]=digest;}
const upstream=execFileSync('git',['-C','upstream/ffmpeg','rev-parse','HEAD'],{encoding:'utf8'}).trim();if(upstream!==identity.metadata.commit||execFileSync('git',['-C','upstream/ffmpeg','status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim())throw Error('Pinned upstream source changed');
const compilerVersion=execFileSync(compiler,['--version'],{encoding:'utf8'}),config=readFileSync(reference+'/ffbuild/config.mak','utf8'),flags=[];
for(const name of ['avformat','avcodec','swresample','avutil']){const line=config.split('\n').find(s=>s.startsWith('EXTRALIBS-'+name+'='));if(!line)throw Error('Missing linker metadata '+name);const literal=line.slice(line.indexOf('=')+1).trim();if(/[$`"'\\]/.test(literal))throw Error('Nonliteral linker metadata');flags.push(...literal.split(/\s+/).filter(Boolean));}
const headers={};for(const name of ['libavformat/avformat.h','libavcodec/avcodec.h','libavutil/md5.h','libavutil/avutil.h'])headers[name]=fileHash('upstream/ffmpeg/'+name);
const inputs={reference:identity.metadata,sourceSha256:fileHash(source),libraries,headers,compiler,compilerVersion,linkerConfigSha256:fileHash(reference+'/ffbuild/config.mak'),flags},inputSha256=hash(JSON.stringify(inputs)),binary=directory+'/native',provenance=directory+'/provenance.json';
if(existsSync(binary)&&existsSync(provenance)){const saved=JSON.parse(readFileSync(provenance,'utf8'));if(saved.inputSha256===inputSha256&&saved.binarySha256===fileHash(binary))process.exit(0);}
mkdirSync(directory,{recursive:true});const temporary=directory+'/native-'+randomUUID();execFileSync(compiler,['-I'+reference,'-I'+resolve('upstream/ffmpeg'),source,...Object.keys(libraries),...flags,'-o',temporary]);for(const [file,digest]of Object.entries(libraries))if(fileHash(file)!==digest)throw Error('Reference changed during build');localReferenceIdentity();
renameSync(temporary,binary);const temporaryProvenance=provenance+'-'+randomUUID();writeFileSync(temporaryProvenance,JSON.stringify({...inputs,inputSha256,binarySha256:fileHash(binary)},null,2)+'\n');renameSync(temporaryProvenance,provenance);
