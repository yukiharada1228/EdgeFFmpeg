// Replays the fast-lane selection of other branches and checks it against an independent oracle (docs/contributing/ci.md).
//   node tools/ci/replay-fast.mjs --worktree <dir> --out <dir> [--oracle-base <ref>] <branch>[@<commit>] ...
// <worktree> is a git worktree of this repository that the replay may check out (detached) at origin/<branch>, or at
// <commit> for <branch>@<commit> (a push of <branch> at that commit). For each branch the replay:
//   - computes the selection exactly as the plan job of a push of <branch> would, but with this checkout's tools/ci
//     (affected.mjs, shards.json): the branch point among fastLane.bases, the changed files and the selected tests;
//   - computes, independently of affected.mjs and esbuild, the tests that must be selected, in five categories:
//       - imports: every test whose transitive imports, resolved by the TypeScript compiler (bundler resolution, so
//         workspace packages through their exports, type-only, re-exports and literal dynamic imports included),
//         reach a changed file; the changed tests themselves count here too;
//       - runtime: every test whose run-time closure reaches a changed file. The run-time closure follows the imports
//         above and every module a source names by a quoted path (a Workers fixture the test bundles, the main module
//         of a Wrangler configuration), but never a test file another source names;
//       - names: every test whose own source names a changed file, or a directory holding one, by a quoted path
//         relative to the root or to the test's directory;
//       - helpers: every test whose run-time closure holds a source that names a changed path that way;
//       - registry state: every test whose run-time closure holds a registry module (packages/**/registry*.ts) that is
//         changed or reaches a changed file, so it sees the registry's state (tests/differential/video-negotiation),
//         and every registry test (fastLane.registryTest in its name);
//     against the branch's own base: the newest of origin/wave2/prep and origin/wave2/base that is a proper ancestor of
//     the branch, or --oracle-base <ref>;
//   - estimates the fast lane's shards and seconds (tools/ci/test-durations.json) next to the full lane's;
//   - passes when the selection includes every required test and its merge base is that base.
// Writes <out>/<branch>.json per branch and <out>/summary.json; exits 1 when a branch fails.
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {basename,posix,relative,resolve} from 'node:path';
import ts from 'typescript';
import {affectedTests} from './affected.mjs';
import {readConfig,readDurations,fastPlan,planShards} from './plan.mjs';
import {SUITES,suiteFiles} from './suites.mjs';

const git=(root,...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:64*1024*1024}).trim();
const tryGit=(root,...args)=>{try{return git(root,...args);}catch{return null;}};
const MODULE=/\.(?:[cm]?[jt]sx?)$/,CONFIG=/(?:^|[/.])wrangler\.jsonc?$/,REGISTRY=/^packages\/.+\/registry[^/]*\.[cm]?[jt]sx?$/;
export const CATEGORIES=Object.freeze(['imports','runtime','names','helpers','registryState']);

/** Import edges of every module, resolved by the TypeScript compiler: file -> Set(file). */
export function importGraph(root,files){
 const fileSet=new Set(files),real=realpathSync(root),edges=new Map(),unresolved=[];
 const options={module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,target:ts.ScriptTarget.ESNext,allowJs:true,checkJs:false,resolveJsonModule:true,allowImportingTsExtensions:true,allowArbitraryExtensions:true,noEmit:true};
 const cache=ts.createModuleResolutionCache(real,name=>name,options);
 const repoPath=absolute=>{let path;try{path=relative(real,realpathSync(absolute)).split('\\').join('/');}catch{return null;}return path.startsWith('..')?null:path;};
 const add=(from,to)=>{if(from!==to){if(!edges.has(from))edges.set(from,new Set());edges.get(from).add(to);}};
 for(const file of files){
  if(!MODULE.test(file))continue;
  let text;try{text=readFileSync(resolve(real,file),'utf8');}catch{continue;}
  const info=ts.preProcessFile(text,true,true);
  for(const {fileName}of [...info.importedFiles,...info.referencedFiles.map(reference=>({fileName:reference.fileName.startsWith('.')?reference.fileName:`./${reference.fileName}`}))]){
   const result=ts.resolveModuleName(fileName,resolve(real,file),options,ts.sys,cache),target=result.resolvedModule?.resolvedFileName;
   if(!target){if(fileName.startsWith('.')||fileName.startsWith('@edge-ffmpeg/'))unresolved.push({from:file,specifier:fileName});continue;}
   const path=repoPath(target);if(!path||!fileSet.has(path))continue;
   add(file,path);
   // A declaration next to its module (x.d.ts beside x.js) stands for both: the test runs the module.
   const stem=path.replace(/\.d\.([cm]?)ts$/,'');
   if(stem!==path)for(const extension of ['.js','.mjs','.cjs'])if(fileSet.has(stem+extension))add(file,stem+extension);
  }
 }
 return {edges,unresolved};
}
/**
 * Repository paths a source names by a quoted literal: a module's quoted strings that contain a slash, a Wrangler
 * configuration's every quoted string (its main module); each taken from the root and from the source's directory.
 * Returns the existing files and directories (directories: every directory above a file of the list).
 */
export function quotedPaths(text,file,{fileSet,directorySet}){
 const found=new Set(),pattern=CONFIG.test(file)?/(")([^"\s$]+)"/g:/(['"`])([^'"`\s$]*\/[^'"`\s$]*)\1/g;
 for(const match of text.matchAll(pattern)){
  const literal=match[2].replace(/[?#].*$/,'');if(!/[\w@]/.test(literal))continue;// '/' or '../' alone names no path
  for(const candidate of [posix.normalize(literal.replace(/^\/+/,'')),posix.normalize(posix.join(posix.dirname(file),literal))].map(path=>path.replace(/\/+$/,'')))
   if(!candidate.startsWith('..')&&(fileSet.has(candidate)||directorySet.has(candidate)))found.add(candidate);
 }
 return found;
}
/**
 * Tests that must be selected for a change, by category (CATEGORIES). Returns {required: Map(test -> first reason),
 * categories: {category: Map(test -> reason)}, registries: [affected registry modules], unresolved, tests}.
 */
export function requiredTests(root,files,changed,{registryTest='registry'}={}){
 const tests=SUITES.flatMap(suite=>suiteFiles(files,suite)),testSet=new Set(tests),fileSet=new Set(files),directorySet=new Set();
 for(const file of files){let directory=posix.dirname(file);while(directory!=='.'&&!directorySet.has(directory)){directorySet.add(directory);directory=posix.dirname(directory);}}
 const read=file=>{try{return readFileSync(resolve(root,file),'utf8');}catch{return '';}};
 const {edges,unresolved}=importGraph(root,files);
 // Run-time edges: the imports, plus every module or Wrangler configuration that a module or Wrangler configuration
 // names by path (a Workers fixture bundled at run time, a configuration's main module). A test file named by another
 // source is no edge: naming a test does not run it.
 const names=new Map(),namesOf=file=>{if(!names.has(file))names.set(file,MODULE.test(file)||CONFIG.test(file)?quotedPaths(read(file),file,{fileSet,directorySet}):new Set());return names.get(file);};
 const runtime=new Map([...edges].map(([from,targets])=>[from,new Set(targets)]));
 for(const file of files)if(MODULE.test(file)||CONFIG.test(file))for(const path of namesOf(file))if(path!==file&&fileSet.has(path)&&!testSet.has(path)&&(MODULE.test(path)||CONFIG.test(path))){if(!runtime.has(file))runtime.set(file,new Set());runtime.get(file).add(path);}
 const reverse=graph=>{const map=new Map();for(const [from,targets]of graph)for(const to of targets){if(!map.has(to))map.set(to,new Set());map.get(to).add(from);}return map;};
 const importers=reverse(edges),runtimeImporters=reverse(runtime);
 // Every source that depends on one of the starts, with the chain back to the start it reached first.
 const dependents=(list,graph)=>{const starts=[...list],previous=new Map(starts.map(start=>[start,null])),queue=[...starts];while(queue.length){const node=queue.shift();for(const importer of graph.get(node)??[])if(!previous.has(importer)){previous.set(importer,node);queue.push(importer);}}return previous;};
 const chain=(previous,node)=>{const list=[];for(let item=node;item!==null&&item!==undefined;item=previous.get(item))list.push(item);return list;};
 const categories=Object.fromEntries(CATEGORIES.map(category=>[category,new Map()])),need=(category,test,reason)=>{if(!categories[category].has(test))categories[category].set(test,reason);};
 const present=changed.filter(file=>fileSet.has(file));
 for(const file of changed)if(testSet.has(file))need('imports',file,'changed');
 const byImports=dependents(present,importers);
 for(const test of tests)if(byImports.has(test)&&!changed.includes(test))need('imports',test,`imports ${chain(byImports,test).slice(1).join(' -> ')}`);
 // A changed file and every directory above it, below the top level.
 const targets=new Set();for(const file of changed){targets.add(file);let directory=posix.dirname(file);while(directory.includes('/')){targets.add(directory);directory=posix.dirname(directory);}}
 const naming=new Map();for(const file of files){const hit=[...namesOf(file)].find(path=>targets.has(path));if(hit)naming.set(file,hit);}
 for(const test of tests)if(naming.has(test))need('names',test,`names ${naming.get(test)}`);
 const byHelpers=dependents(naming.keys(),runtimeImporters);
 for(const test of tests)if(byHelpers.has(test)){const path=chain(byHelpers,test),source=path.at(-1);need('helpers',test,`${path.slice(1).join(' -> ')||test} names ${naming.get(source)}`);}
 const reached=dependents(present,runtimeImporters),registries=files.filter(file=>REGISTRY.test(file)&&reached.has(file)).sort();
 for(const test of tests)if(reached.has(test)&&!changed.includes(test))need('runtime',test,`reaches ${chain(reached,test).slice(1).join(' -> ')}`);
 const byRegistry=dependents(registries,runtimeImporters);
 for(const test of tests)if(byRegistry.has(test))need('registryState',test,`sees ${chain(byRegistry,test).at(-1)} (${chain(byRegistry,test).slice(1).join(' -> ')})`);
 for(const test of tests)if(basename(test).includes(registryTest))need('registryState',test,'registry test');
 const required=new Map();for(const category of CATEGORIES)for(const [test,reason]of categories[category])if(!required.has(test))required.set(test,`${category}: ${reason}`);
 return {required,categories,registries,unresolved,tests};
}
function linkWorkspaces(root){
 const directory=resolve(root,'node_modules/@edge-ffmpeg');rmSync(directory,{recursive:true,force:true});mkdirSync(directory,{recursive:true});
 for(const name of readdirSync(resolve(root,'packages'))){
  const manifest=resolve(root,'packages',name,'package.json');if(!existsSync(manifest))continue;
  const packageName=JSON.parse(readFileSync(manifest,'utf8')).name;if(typeof packageName!=='string'||!packageName.startsWith('@edge-ffmpeg/'))continue;
  symlinkSync(`../../packages/${name}`,resolve(directory,packageName.slice('@edge-ffmpeg/'.length)));
 }
}
/** The branch's own base: the newest wave2 base that is a proper ancestor of HEAD. */
function oracleBase(root,given){
 if(given)return git(root,'rev-parse',`${given}^{commit}`);
 const head=git(root,'rev-parse','HEAD');
 for(const ref of ['origin/wave2/prep','origin/wave2/base']){const commit=tryGit(root,'rev-parse',`${ref}^{commit}`);if(commit&&commit!==head&&tryGit(root,'merge-base','--is-ancestor',commit,'HEAD')!==null)return commit;}
 return null;
}
const estimate=plan=>{const seconds=SUITES.flatMap(suite=>plan.estimatedSeconds?.[suite]??[]);return {shards:seconds.length,longestShard:Math.max(0,...seconds),total:Math.round(seconds.reduce((sum,value)=>sum+value,0))};};
/** Measured seconds of a list of test files (an unmeasured file counts its suite's mean, as the planner does). */
const secondsOf=(list,files,{config,durations})=>{
 const measured=durations.profiles?.[config.profile]?.files??{};let total=0;
 for(const suite of SUITES){const all=suiteFiles(files,suite),known=all.filter(file=>Object.hasOwn(measured,file)),mean=known.length?known.reduce((sum,file)=>sum+measured[file],0)/known.length:1;for(const file of suiteFiles(list,suite))total+=measured[file]??mean;}
 return Math.round(total);
};
export async function replay(target,{worktree,config=readConfig(),durations=readDurations(),given=null}){
 const [branch,at=null]=target.split('@');
 if(git(worktree,'status','--porcelain','--untracked-files=no'))throw new Error(`${worktree} has uncommitted changes`);
 git(worktree,'checkout','-q','--detach',at??`origin/${branch}`);linkWorkspaces(worktree);
 const head=git(worktree,'rev-parse','HEAD'),files=git(worktree,'ls-files','--cached','--others','--exclude-standard').split('\n').filter(Boolean).sort();
 const started=Date.now(),selection=await affectedTests({root:worktree,base:config.fastLane.bases,files,config,current:branch}),selectionMs=Date.now()-started;
 const base=oracleBase(worktree,given),changed=base?git(worktree,'diff','--name-only','--no-renames',base,'HEAD').split('\n').filter(Boolean).sort():null;
 const oracleStarted=Date.now(),oracle=changed?requiredTests(worktree,files,changed,{registryTest:config.fastLane.registryTest}):null,oracleMs=Date.now()-oracleStarted;
 const selected=new Set(selection.tests),missing=oracle?[...oracle.required].filter(([test])=>!selected.has(test)).map(([test,reason])=>({test,reason})):null;
 const plan=fastPlan(files,selection,{config,durations}),full=planShards(files,{counts:config.shards,durations,profile:config.profile});
 const problems=[];
 if(!base)problems.push('no wave2 base is a proper ancestor of the branch');
 if(base&&selection.mergeBase!==base)problems.push(`the selection's merge base ${selection.mergeBase} (${selection.base}) is not the branch's base ${base}`);
 if(changed&&JSON.stringify(changed)!==JSON.stringify(selection.changed))problems.push('the selection changed files differ from the diff against the base');
 if(missing?.length)problems.push(`${missing.length} required tests are not selected`);
 const categories=oracle?Object.fromEntries(CATEGORIES.map(category=>[category,{required:oracle.categories[category].size,missing:[...oracle.categories[category].keys()].filter(test=>!selected.has(test)).length}])):null;
 return {branch,at,head,base:selection.base,mergeBase:selection.mergeBase,oracleBase:base,rejectedBases:selection.rejectedBases,changed:selection.changed,all:selection.all,
  testFiles:SUITES.flatMap(suite=>suiteFiles(files,suite)).length,selected:selection.tests.length,required:oracle?.required.size??null,categories,registries:oracle?.registries??null,missing,
  beyondRequired:oracle?selection.tests.filter(test=>!oracle.required.has(test)).length:null,
  counts:Object.fromEntries(SUITES.map(suite=>[suite,{files:plan.suites[suite].flat().length,shards:plan.suites[suite].length}])),
  estimatedSeconds:{fast:estimate(plan),full:estimate(full),required:oracle?secondsOf([...oracle.required.keys()],files,{config,durations}):null},
  selectionMs,oracleMs,graphFailures:selection.graphFailures??[],unresolvedImports:oracle?.unresolved.length??null,
  problems,passed:problems.length===0,selectedTests:selection.tests,selectionReasons:Object.fromEntries(selection.tests.map(test=>[test,selection.reasons[test]?.[0]??null])),
  requiredTests:oracle?Object.fromEntries(oracle.required):null};
}

if(import.meta.url===`file://${process.argv[1]}`){
 const args=process.argv.slice(2),option=name=>{const at=args.indexOf(name);if(at<0)return null;const value=args[at+1];args.splice(at,2);return value;};
 const cwd=process.env.INIT_CWD??process.cwd(),worktree=resolve(cwd,option('--worktree')??''),out=resolve(cwd,option('--out')??'.build/ci/replay'),given=option('--oracle-base');
 if(!args.length||!existsSync(resolve(worktree,'.git'))){console.error('Usage: node tools/ci/replay-fast.mjs --worktree <git worktree> --out <dir> [--oracle-base <ref>] <branch>[@<commit>] ...');process.exit(2);}
 mkdirSync(out,{recursive:true});const config=readConfig(),durations=readDurations(),results=[];
 const columns=['branch','base','changed','selected','required',...CATEGORIES,'missing','fast-shards','fast-longest-s','fast-total-s','required-total-s','full-total-s','selection-s','result'];
 console.log(columns.join('\t'));
 for(const target of args){
  let result;try{result=await replay(target,{worktree,config,durations,given});}catch(error){result={branch:target,passed:false,problems:[String(error.message??error)]};}
  writeFileSync(resolve(out,`${target.replaceAll('/','__')}.json`),JSON.stringify(result,null,1)+'\n');
  const {selectedTests,requiredTests:_,selectionReasons,...brief}=result;results.push(brief);
  const fast=result.estimatedSeconds?.fast,full=result.estimatedSeconds?.full;
  console.log([target,result.base,result.changed?.length,result.selected,result.required,...CATEGORIES.map(category=>result.categories?.[category]?.required),result.missing?.length,fast?.shards,fast?.longestShard?.toFixed(0),fast?.total,result.estimatedSeconds?.required,full?.total,((result.selectionMs??0)/1000).toFixed(1),result.passed?'PASS':`FAIL ${result.problems.join('; ')}`].join('\t'));
 }
 const tools=git(resolve(import.meta.dirname,'../..'),'rev-parse','HEAD');
 writeFileSync(resolve(out,'summary.json'),JSON.stringify({tools,config:config.fastLane,branches:results.length,passed:results.filter(result=>result.passed).length,results},null,1)+'\n');
 process.exitCode=results.every(result=>result.passed)?0:1;
}
