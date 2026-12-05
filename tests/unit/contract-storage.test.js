import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {decodeContractDocument,encodeContractDocument,stringifyContractDocument} from '../../tools/compatibility-report/contracts.mjs';
import {platformPolicy,summarizeContracts} from '../../tools/compatibility-report/summarize.mjs';
const rows=[
 {id:'case.a',file:'tests/a.test.ts',name:'case A',modes:['semantic'],scope:'A bounded claim',platforms:['darwin-arm64'],referenceOptions:{flags:['-cpuflags','0'],nested:{enabled:true}},tolerance:{absolute:0.00001}},
 {id:'case.b',file:'tests/a.test.ts',name:'case B',modes:['semantic'],scope:'A bounded claim',platforms:['darwin-arm64'],referenceOptions:{flags:['-cpuflags','0'],nested:{enabled:true}},tolerance:{absolute:0.00001}},
 {id:'case.c',file:'tests/b.test.ts',name:'case C',scope:'A different claim',modes:['bit-exact-video']}
];
it('round trips complete ordered JSON records and keeps metadata independent per case',()=>{
 const document=encodeContractDocument(rows);expect(document.groups).toHaveLength(2);expect(document.contracts).toEqual([[0,'case.a','case A'],[0,'case.b','case B'],[1,'case.c','case C']]);
 const decoded=decodeContractDocument(JSON.parse(stringifyContractDocument(document)));expect(JSON.stringify(decoded)).toBe(JSON.stringify(rows));expect(stringifyContractDocument(decoded)).toBe(stringifyContractDocument(document));
 decoded[0].platforms.push('linux-x64');decoded[0].referenceOptions.nested.enabled=false;expect(decoded[1].platforms).toEqual(['darwin-arm64']);expect(decoded[1].referenceOptions.nested.enabled).toBe(true);expect(document.groups[0].values.referenceOptions.nested.enabled).toBe(true);
});
it('preserves exact resolution, duplicate failures and platform skip policy for compact documents',()=>{
 const compact=encodeContractDocument(rows),suites={differential:{status:'passed',assertions:rows.map(row=>({file:row.file,name:row.name,status:'passed'}))}};
 expect(summarizeContracts(compact,suites,'darwin-arm64')).toEqual(summarizeContracts(rows,suites,'darwin-arm64'));
 for(const platform of ['darwin-arm64','linux-x64',null])expect(platformPolicy(compact,platform)).toEqual(platformPolicy(rows,platform));
 const duplicate={differential:{status:'passed',assertions:[...suites.differential.assertions,suites.differential.assertions[0]]}};
 expect(summarizeContracts(compact,duplicate,'darwin-arm64')[0].status).toBe('failed');
 expect(()=>summarizeContracts(encodeContractDocument([...rows,rows[0]]),{},null)).toThrow('duplicate');
});
it('rejects unknown schemas, corrupt group references, missing fields and invalid tuples',()=>{
 const document=encodeContractDocument(rows);
 for(const invalid of [
  {...document,schemaVersion:2},{...document,extra:true},{...document,groups:[{keys:['id','name','scope'],values:{}}]},
  {...document,groups:[{keys:['id','id','name'],values:{}}]},
  {...document,groups:[{keys:['id','name'],values:{id:'override'}}]},
  {...document,contracts:[[99,'id','name']]},{...document,contracts:[[-1,'id','name']]},
  {...document,contracts:[[0,'id','name','extra']]},{...document,contracts:[[0,'','name']]},
  {...document,contracts:[[0.5,'id','name']]},{...document,contracts:[[0,'id',null]]}
 ])expect(()=>decodeContractDocument(invalid)).toThrow();
 expect(()=>encodeContractDocument([{...rows[0],tolerance:{absolute:Infinity}}])).toThrow();
});
it('retains prototype-named JSON fields as own data without changing object prototypes',()=>{
 const row=JSON.parse('{"id":"safe","name":"safe","file":"tests/a.test.ts","modes":["semantic"],"scope":"bounded","__proto__":{"polluted":true},"constructor":{"value":3}}'),decoded=decodeContractDocument(encodeContractDocument([row]))[0];
 expect(JSON.stringify(decoded)).toBe(JSON.stringify(row));expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);expect({}.polluted).toBeUndefined();expect(Object.hasOwn(decoded,'__proto__')).toBe(true);
});
it('accepts the checked-in compact catalog and retains exact append order when registering a case',()=>{
 const stored=readFileSync(new URL('../../compat/test-contracts.json',import.meta.url),'utf8'),document=JSON.parse(stored),decoded=decodeContractDocument(document),appended={...decoded[0],id:'storage.append',name:'storage append'};expect(document.schemaVersion).toBe(1);expect(stringifyContractDocument(document)).toBe(stored);
 const expanded=decodeContractDocument(encodeContractDocument([...decoded,appended]));expect(expanded.at(-1)).toEqual(appended);expect(expanded.slice(0,-1)).toEqual(decoded);expect(new Set(decoded.map(row=>row.id)).size).toBe(decoded.length);
});
