import {expect,it} from 'vitest';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {darwinAtan2,darwinExp,darwinExp2,darwinHypot,darwinLog,darwinSinCos,fma} from '../../packages/avfilter/src/audio/darwin-libm.js';
/** Results of the host libsystem_m.dylib (Libm-3312.1, macOS arm64e) recorded by a C program calling exp, log, exp2, atan2, hypot and
 * __sincos_stret: each string is the input bit pattern(s) followed by the result(s). The exp/log inputs are ones where V8's fdlibm differs. */
const recorded:Readonly<Record<string,readonly string[]>>={
  exp:[
   'c03c11b040ae84c03d66b42509a8e5cd',
   'c030e9bf3bf9a9c33e683e9e37baf643',
   '3fee6efd8f6d64154004b516e39439bb',
   'c03a927247d34ade3d895cce16eec171',
   'c0088afc2e52e5ce3fa7d18672595121',
   'c036b254b7406c0a3de31a581c1f2aeb',
   'c032d0a269aca94f3e3cf46559f44f51',
   'c02450f4e2b0c4b43f04524c0b4f5549',
   'c02ca91765a8a9ed3ea40dcb6275810d',
   'c038853d2b1d735e3db8aa79dddc6817',
   'c03a041a8ab967083d961cd9282db391',
   'bfd55ba7ef985b3c3fe6eb8f4b0eb87b',
   'c0045f6f8468b2043fb40e974b30de41',
   'c005ed50a1b1ffe83fb083f99b491903',
   'c032ff8fc828c2ba3e381ae5b52d7517',
   'c039f1f82ec953273d97bc6377dd79bd',
   'c01cb7cc91a1450b3f48f89580db949f',
   'bffd4cbb4877d79a3fc481f3fb7ae15f',
   'c03c85b1aa0dae513d5cdcb0500af5d3',
   'c0042ce4c821a9453fb48ee1e75c499f',
   'c039edd9d7ea79d03d981eef8b1ff0f3',
   'c00816a8e094bda83fa935e2ec78f15f',
   'c0148a83f4c348643f781b5c513e74e5',
   'c035263738db449c3e0670ca3f93c855'
  ],
  log:[
   '3fe3ca0b54326fecbfdec21d325f49b9',
   '3fe50068c7c3712bbfdaf3ea00c8a4d1',
   '3fdab37e2a518ee1bfebf9415dcb01bf',
   '3fde27a28f3f6bbfbfe814caeb7849eb',
   '3fd9e328ac4a307ebfecf6d138c08ad7',
   '3fe5e95f3e126a8bbfd83cefd5fa4438',
   '3fdc08242378f7b1bfea6ada1a210ab1',
   '3fe6610129bf67bdbfd6e32f649bcb89',
   '3fe1e57e0ccca779bfe298a4cf98ec73',
   '3fe49c3115cbf7bbbfdc2832b16692e7',
   '3fe1bb95aafe0d87bfe2e3ec1d6ef3d5',
   '3fe3da76d35da4e6bfde8d18baa9d251',
   '3fd8c5b288caf1e1bfee5f823fe9f9c9',
   '3fe491ce0a294076bfdc487be2a4c45f',
   '3fdcbdc1b65eca7fbfe99e1b5ea4eaa9',
   '3fd804010dd22568bfef5d9dbc72e33d',
   '3fe3f47b0b589235bfde39716455c239',
   '3fe0dfe12de7273abfe47a4f9a143cc9',
   '3fe9f8e6c76182d3bfcab6e4547d982f',
   '3fe157597ea46fa7bfe39ad4931d48c1',
   '3fe46a8185d5687dbfdcc33784d132d9',
   '3fe26d53e8286b34bfe1a94add7c89f7',
   '3fe3a82273f9c4fdbfdf30263cc3877f',
   '3fe4c186a6b96cfabfdbb4ac61532e51'
  ],
  exp2:[
   'c041a3e3b688b7b73dba590c97fee803',
   'c041d07970167efd3db4b23a2d7c437f',
   '406b111609d981664d772a8254d92e3f',
   '402e48b5987292af40e1a7b2877ddbcf',
   'c02eb0db54f0efd43ef92fbc0a6cb5b2',
   'c019c377a36cc0443f8792e629a18e73',
   '40775464611a6c1157435a70fa3607c6',
   'c02ff868c07c97b23ef02a4f36a84a14',
   '403d83845fca44ec41c6d80b707cc5a2',
   'c027ff489eaf4d843f3003f95e5e7439',
   'c08166cbef4312d11d21c220bc74ca23',
   '403c07f30cb097ea41b0591e1093b9df',
   'c032064f1cfbd18c3ecf753fe3eb25a4',
   '400973fe3286ed0a4022258fad69b67a',
   '4087dc5331505e126fa7460982523b22',
   'c03c7dfb2c87551a3e26c05e900dd82b',
   'bffe033a93b719043fd170479ca9d07a',
   '4041ad4e98e56b83422472f42e27e039',
   'c080f17057bb1b511e0c3fd4a17b9e1c',
   'c03bab43a2287e963e34204b4d7ac838',
   'c0382adce0f87c073e6c7e5e0fda6233',
   'c009de6657d893b03fbb37687af6e393',
   '409098b3e36bddec7ff0000000000000',
   'c03462bc7757d6d73ea87e44fd303461'
  ],
  atan2:[
   'c062c7b27ab656844027af6ece99e5f9bff7dfc859820a6f',
   '3f4af813587ca1764000c266cd7707c53f39bf3ef7e44815',
   '338ddf23ad3a8b077ada92944a00dfd10000000000000000',
   'c0420f44a9f6ba30bf730cb17be8d9c8bff922825872d1e5',
   '40490e378f7ed56ec04f499f9d2e0b8f4003bb18b0e8c2aa',
   '3f488073ce68f6f63fdde07bad6c19803f5a3e2e10c0a40f',
   '8a538e7b22e560ff5d8c503d2a1b75fe8000000000000000',
   '40542c83abf0f8013f7771c2d2d4f89a3ff921b0f42b6b0e',
   '3fb9653d06afd4004040e431c4be48fc3f680e23eb25fc5b',
   '3f15f7b73ab4930a402099b082e05ca73ee52c55b25829ec',
   'c0958c2fa23f8b12c0c35f6e62f37084c008070e7107e5a9',
   '4029016fc03a1deac008bf6821f226623ffd03779ef5cb32',
   'c013322e91f4b80cc03749bf856f673dc00781c61a5627f2',
   '3f43ade79dd568a640119f52c6e3fd2a3f21de1a5f5dfc64',
   'bc8092703734952ebcec180b67d27784c0090f1b2cb3741a',
   'bf804c7d11eb164ec01298be32879878c0091e79dbf08d7f',
   '40440d37bf239928406335136692db3e3fd056beee6dc35e',
   '3f2213c808d34c874018cae241c7379b3ef7552234d6e3e9',
   'd7241848d478d8f1e501d9322af83500c00921fb54442d18',
   '3f489a2b87e25c02c023488a53dc1b20400921d280b1a317',
   'c0634df91d5fe3b84063d2faae4cb3a5bfe8b536c447c50e',
   '3f2d9c13a5ecdae140107864e6532a853f0cc3a2fa4ba485',
   'ca03504cd607c0561f78b3bb02fd1a56bff921fb54442d18',
   '40563bd26ab0ea07408d4d36ae3eee583fb8357101c6af3c'
  ],
  hypot:[
   'c062c7b27ab656844027af6ece99e5f94062d69c2321632b',
   '3f4af813587ca1764000c266cd7707c54000c266e32a04ac',
   '338ddf23ad3a8b077ada92944a00dfd17ada92944a00dfd1',
   'c0420f44a9f6ba30bf730cb17be8d9c840420f44ac79ba81',
   '40490e378f7ed56ec04f499f9d2e0b8f40540ab2b15a6270',
   '3f488073ce68f6f63fdde07bad6c19803fdde07e306b6a34',
   '8a538e7b22e560ff5d8c503d2a1b75fe5d8c503d2a1b75fe',
   '40542c83abf0f8013f7771c2d2d4f89a40542c83accaede9',
   '3fb9653d06afd4004040e431c4be48fc4040e4368a8826c9',
   '3f15f7b73ab4930a402099b082e05ca7402099b082e3fee7',
   'c0958c2fa23f8b12c0c35f6e62f3708440c38f228a3d36ef',
   '4029016fc03a1deac008bf6821f226624029c2772dc9c18d',
   'c013322e91f4b80cc03749bf856f673d4037c7041dcf2ebd',
   '3f43ade79dd568a640119f52c6e3fd2a40119f52c9a33b99',
   'bc8092703734952ebcec180b67d277843cec18599b9c2eea',
   'bf804c7d11eb164ec01298be32879878401298bffba4fb14',
   '40440d37bf239928406335136692db3e4063d9c81900f835',
   '3f2213c808d34c874018cae241c7379b4018cae241e1943a',
   'd7241848d478d8f1e501d9322af835006501d9322af83500',
   '3f489a2b87e25c02c023488a53dc1b204023488a54d7361d',
   'c0634df91d5fe3b84063d2faae4cb3a5406babade5e30f1e',
   '3f2d9c13a5ecdae140107864e6532a8540107864e6bda0e1',
   'ca03504cd607c0561f78b3bb02fd1a564a03504cd607c056',
   '40563bd26ab0ea07408d4d36ae3eee58408d6ee1197fa99d'
  ],
  sincos:[
   'c0377769ea6d893f3fefdaaefd2d26a8bfb86833617b60e6',
   'bffd9715b452c6afbfeec426bcb05713bfd19999369aba96',
   '40021621d74408493fe8adfe3aeecdbabfe45e940eaae164',
   'bfe6ee067d45e5a7bfe5046f6fd6ffda3fe8215c3b0c1d66',
   '402506c8463ca710bfec59701376d0d3bfddaf984ab4890e',
   '3fda3292a11d7adf3fd978d8e42e2d9f3fed5b37cff88379',
   'bfb3f28d468d5de4bfb3ed62d294753b3fefe724cbf40d4b',
   'bff8b4778a5defa2bfeffd1273920bb53f9b601cb3d0fa62',
   'bff9fea38e5299b0bfeff41da33d835dbfab919d0f2aa6e5',
   'c0064976fc32f678bfd649ff80cb270ebfedff24ff2bf541',
   'bff6a58a8d2bcb57bfef9d4edbc1155f3fc3cf0fb56c7511',
   '40049aac82666a8a3fe12983ec82c3babfeb022e1ded966d',
   'c0350126b3f4f848bfeab1a2f715eeb2bfe1a5c5f31bc17d',
   '3fd57c6806d8c9d43fd515aa3a88b64a3fee36ac4d490b8e',
   '4000fc0d5cb6351b3feb3e1dfdfd4814bfe0c9bcfc8f5c56',
   'bff7acecf25b0645bfefde0bd43710c23fb748a66c66beaa',
   'c035984f58820e06bfd8b2a7f6a81099bfed85701ff4fd03',
   'c004a27f6102b3cdbfe10f11ea967bb6bfeb12e9e39f27f0',
   '4000991297dd60a43fec059a1dd155c1bfdee7960160b597',
   'c005fb976db9bc3dbfd88db7a3e103afbfed8d232a6b635e',
   '401512a0b958b642bfeb2eeb466f3f133fe0e24dc2daab87',
   '400217d6f05e12a23fe8a9a4bcd088f7bfe463d805ac4ad7',
   '4002c8c186a9369c3fe6cfbedb30e75fbfe6711afbdb0912',
   'bff3ab6b9923d4bfbfee2716b4de37053fd56e2d3be5e503'
  ]
};
const view=new DataView(new ArrayBuffer(8));
const words=(text:string)=>Array.from({length:text.length/16},(_,index)=>{view.setBigUint64(0,BigInt(`0x${text.slice(16*index,16*index+16)}`));return view.getFloat64(0);});
const same=(got:number,want:number)=>Object.is(got,want)||Number.isNaN(got)&&Number.isNaN(want);
it('reproduces recorded macOS arm64 libm results bit for bit, including inputs where V8 Math differs',()=>{
  let differsFromMath=0;
  for(const entry of recorded.exp!){const [x,y]=words(entry) as [number,number];expect(same(darwinExp(x),y),`exp ${x}`).toBe(true);if(Math.exp(x)!==y)differsFromMath++;}
  for(const entry of recorded.log!){const [x,y]=words(entry) as [number,number];expect(same(darwinLog(x),y),`log ${x}`).toBe(true);if(Math.log(x)!==y)differsFromMath++;}
  for(const entry of recorded.exp2!){const [x,y]=words(entry) as [number,number];expect(same(darwinExp2(x),y),`exp2 ${x}`).toBe(true);}
  for(const entry of recorded.atan2!){const [y,x,r]=words(entry) as [number,number,number];expect(same(darwinAtan2(y,x),r),`atan2 ${y} ${x}`).toBe(true);}
  for(const entry of recorded.hypot!){const [a,b,r]=words(entry) as [number,number,number];expect(same(darwinHypot(a,b),r),`hypot ${a} ${b}`).toBe(true);}
  for(const entry of recorded.sincos!){const [x,s,c]=words(entry) as [number,number,number];const [sin,cos]=darwinSinCos(x);expect(same(sin,s)&&same(cos,c),`sincos ${x}`).toBe(true);}
  expect(differsFromMath).toBe(48);
});
it('follows the special-value branches of each routine',()=>{
  expect(darwinExp(0)).toBe(1);expect(darwinExp(-Infinity)).toBe(0);expect(darwinExp(Infinity)).toBe(Infinity);expect(darwinExp(710)).toBe(Infinity);expect(darwinExp(-746)).toBe(0);expect(Number.isNaN(darwinExp(NaN))).toBe(true);
  expect(darwinExp(-740)).toBeGreaterThan(0);expect(darwinExp(-740)).toBeLessThan(2**-1022);
  expect(darwinExp2(-0)).toBe(1);expect(darwinExp2(10)).toBe(1024);expect(darwinExp2(1024)).toBe(Infinity);expect(darwinExp2(-1100)).toBe(0);expect(darwinExp2(-1074)).toBe(2**-1074);
  expect(darwinLog(1)).toBe(0);expect(darwinLog(0)).toBe(-Infinity);expect(darwinLog(-0)).toBe(-Infinity);expect(Number.isNaN(darwinLog(-1))).toBe(true);expect(darwinLog(Infinity)).toBe(Infinity);
  expect(darwinLog(2**-1074)).toBeCloseTo(-744.4400719213812,12);
  expect(darwinHypot(3,4)).toBe(5);expect(darwinHypot(Infinity,NaN)).toBe(Infinity);expect(Number.isNaN(darwinHypot(NaN,1))).toBe(true);expect(darwinHypot(0,-2)).toBe(2);
  expect(darwinAtan2(0,0)).toBe(0);expect(Object.is(darwinAtan2(-0,0),-0)).toBe(true);expect(darwinAtan2(0,-0)).toBe(Math.PI);expect(darwinAtan2(1,1)).toBe(Math.PI/4);expect(Number.isNaN(darwinAtan2(NaN,1))).toBe(true);
  expect(darwinSinCos(0)).toEqual([0,1]);expect(Object.is(darwinSinCos(-0)[0],-0)).toBe(true);
  expect(()=>darwinSinCos(1e6)).toThrow(RangeError);expect(()=>darwinSinCos(NaN)).toThrow(RangeError);
});
it('computes fused multiply-adds with one rounding on the error-free fast path and the exact fallback',()=>{
  let state=0x12345678;const random=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state/2**32;};
  for(let i=0;i<20000;i++){
    const value=()=>(random()*2-1)*2**Math.floor(random()*120-60),a=value(),b=value(),c=i%4===0?-a*b*(1+(random()-0.5)*2**-50):i%4===1?value()*2**-60:value();
    expect(fma(a,b,c),`${a} ${b} ${c}`).toBe(fusedMultiplyAdd(a,b,c,53));
  }
  // Exact cancellation, subnormal and huge products, and non-finite operands (IEEE a*b+c for non-finite factors, the addend otherwise).
  expect(fma(1+2**-52,1-2**-52,-1)).toBe(-(2**-104));expect(fma(2**-1000,2**-70,0)).toBe(2**-1070);expect(fma(1e300,1e300,-1e300)).toBe(Infinity);
  expect(fma(1e300,1e300,-Infinity)).toBe(-Infinity);expect(Number.isNaN(fma(Infinity,0,1))).toBe(true);expect(fma(2,3,Infinity)).toBe(Infinity);expect(Number.isNaN(fma(NaN,1,1))).toBe(true);
});
