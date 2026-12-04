/** Settle every running case before the caller removes its staged files. */
export async function runIndependentCases(cases:readonly (()=>Promise<void>)[]):Promise<void>{
 let next=0,failed=false;const errors:unknown[]=[];
 await Promise.all(Array.from({length:3},async()=>{while(!failed){const index=next++;if(index>=cases.length)return;try{await cases[index]!();}catch(error){errors.push(error);failed=true;}}}));
 if(errors.length===1)throw errors[0];if(errors.length)throw new AggregateError(errors,'Independent conformance cases failed');
}
