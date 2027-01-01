// Constant tables of the pinned FFmpeg 9.0.2 MPEG audio Layer III decoder
// (libavcodec/mpegaudiotabs.h, mpegaudiodec_common.c, mpegaudiodsp_data.c,
// mpegaudiodec_float.c, mpegaudiodec_fixed.c). LGPL-2.1-or-later.
import {mpaHuffLens,mpaHuffSizesMinusOne,mpaHuffSymbols} from './huffman-tables.js';

export const mpaBitrateTab:readonly (readonly (readonly number[])[])[]=[
 [[0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]],
 [[0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]]];
export const mpaFreqTab:readonly number[]=[44100,48000,32000];

export const slenTable:readonly (readonly number[])[]=[[0,0,0,0,3,1,1,1,2,2,2,3,3,3,4,4],[0,1,2,3,0,1,2,3,1,2,3,1,2,3,2,3]];
export const lsfNsfTable:readonly (readonly (readonly number[])[])[]=[
 [[6,5,5,5],[9,9,9,9],[6,9,9,9]],[[6,5,7,3],[9,9,12,6],[6,9,12,6]],[[11,10,0,0],[18,18,0,0],[15,18,0,0]],
 [[7,7,7,0],[12,12,12,0],[6,15,12,0]],[[6,6,6,3],[12,9,9,6],[6,12,9,6]],[[8,8,5,0],[15,12,9,0],[6,18,9,0]]];
/** ff_mpa_huff_data: [vlc table index, linbits] per table_select. */
export const mpaHuffData:readonly (readonly [number,number])[]=[
 [0,0],[1,0],[2,0],[3,0],[0,0],[4,0],[5,0],[6,0],[7,0],[8,0],[9,0],[10,0],[11,0],[12,0],[0,0],[13,0],
 [14,1],[14,2],[14,3],[14,4],[14,6],[14,8],[14,10],[14,13],[15,4],[15,5],[15,6],[15,7],[15,8],[15,9],[15,11],[15,13]];
export const mpaQuadCodes:readonly (readonly number[])[]=[[1,5,4,5,6,5,4,4,7,3,6,0,7,2,3,1],[15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0]];
export const mpaQuadBits:readonly (readonly number[])[]=[[1,4,4,5,4,6,5,6,4,5,5,6,5,6,6,6],[4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4]];
export const bandSizeLong:readonly (readonly number[])[]=[
 [4,4,4,4,4,4,6,6,8,8,10,12,16,20,24,28,34,42,50,54,76,158],
 [4,4,4,4,4,4,6,6,6,8,10,12,16,18,22,28,34,40,46,54,54,192],
 [4,4,4,4,4,4,6,6,8,10,12,16,20,24,30,38,46,56,68,84,102,26],
 [6,6,6,6,6,6,8,10,12,14,16,20,24,28,32,38,46,52,60,68,58,54],
 [6,6,6,6,6,6,8,10,12,14,16,18,22,26,32,38,46,54,62,70,76,36],
 [6,6,6,6,6,6,8,10,12,14,16,20,24,28,32,38,46,52,60,68,58,54],
 [6,6,6,6,6,6,8,10,12,14,16,20,24,28,32,38,46,52,60,68,58,54],
 [6,6,6,6,6,6,8,10,12,14,16,20,24,28,32,38,46,52,60,68,58,54],
 [12,12,12,12,12,12,16,20,24,28,32,40,48,56,64,76,90,2,2,2,2,2]];
export const bandSizeShort:readonly (readonly number[])[]=[
 [4,4,4,4,6,8,10,12,14,18,22,30,56],[4,4,4,4,6,6,10,12,14,16,20,26,66],[4,4,4,4,6,8,12,16,20,26,34,42,12],
 [4,4,4,6,6,8,10,14,18,26,32,42,18],[4,4,4,6,8,10,12,14,18,24,32,44,12],[4,4,4,6,8,10,12,14,18,24,30,40,18],
 [4,4,4,6,8,10,12,14,18,24,30,40,18],[4,4,4,6,8,10,12,14,18,24,30,40,18],[8,8,8,12,16,20,24,28,36,2,2,2,26]];
export const mpaPretab:readonly (readonly number[])[]=[
 [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],[0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,2,2,3,3,3,2,0]];
/** ff_band_index_long: cumulative half band sizes. */
export const bandIndexLong:readonly Uint16Array[]=bandSizeLong.map(sizes=>{const index=new Uint16Array(23);let k=0;for(let j=0;j<22;j++){index[j]=k;k+=sizes[j]!>>1;}index[22]=k;return index;});
export const mpaEnwindow=Int32Array.of(
 0,-1,-1,-1,-1,-1,-1,-2,-2,-2,-2,-3,-3,-4,-4,-5,-5,-6,-7,-7,-8,-9,-10,-11,-13,-14,-16,-17,-19,-21,-24,-26,
 -29,-31,-35,-38,-41,-45,-49,-53,-58,-63,-68,-73,-79,-85,-91,-97,-104,-111,-117,-125,-132,-139,-147,-154,-161,-169,-176,-183,-190,-196,-202,-208,
 213,218,222,225,227,228,228,227,224,221,215,208,200,189,177,163,146,127,106,83,57,29,-2,-36,-72,-111,-153,-197,-244,-294,-347,-401,
 -459,-519,-581,-645,-711,-779,-848,-919,-991,-1064,-1137,-1210,-1283,-1356,-1428,-1498,-1567,-1634,-1698,-1759,-1817,-1870,-1919,-1962,-2001,-2032,-2057,-2075,-2085,-2087,-2080,-2063,
 2037,2000,1952,1893,1822,1739,1644,1535,1414,1280,1131,970,794,605,402,185,-45,-288,-545,-814,-1095,-1388,-1692,-2006,-2330,-2663,-3004,-3351,-3705,-4063,-4425,-4788,
 -5153,-5517,-5879,-6237,-6589,-6935,-7271,-7597,-7910,-8209,-8491,-8755,-8998,-9219,-9416,-9585,-9727,-9838,-9916,-9959,-9966,-9935,-9863,-9750,-9592,-9389,-9139,-8840,-8492,-8092,-7640,-7134,
 6574,5959,5288,4561,3776,2935,2037,1082,70,-998,-2122,-3300,-4533,-5818,-7154,-8540,-9975,-11455,-12980,-14548,-16155,-17799,-19478,-21189,-22929,-24694,-26482,-28289,-30112,-31947,-33791,-35640,
 -37489,-39336,-41176,-43006,-44821,-46617,-48390,-50137,-51853,-53534,-55178,-56778,-58333,-59838,-61289,-62684,-64019,-65290,-66494,-67629,-68692,-69679,-70590,-71420,-72169,-72835,-73415,-73908,-74313,-74630,-74856,-74992,
 75038);
const f=Math.fround;
/** Float intensity stereo table (mpegaudiodec_float.c is_table). */
export const isTableFloat:readonly Float32Array[]=[
 Float32Array.of(0,2.113248705863952637e-01,3.660253882408142090e-01,5.000000000000000000e-01,6.339746117591857910e-01,7.886751294136047363e-01,1,0,0,0,0,0,0,0,0,0),
 Float32Array.of(1,7.886751294136047363e-01,6.339746117591857910e-01,5.000000000000000000e-01,3.660253882408142090e-01,2.113248705863952637e-01,0,0,0,0,0,0,0,0,0,0)];
export const isTableFixed:readonly Int32Array[]=[
 Int32Array.of(0x000000,0x1B0CB1,0x2ED9EC,0x400000,0x512614,0x64F34F,0x800000,0,0,0,0,0,0,0,0,0),
 Int32Array.of(0x800000,0x64F34F,0x512614,0x400000,0x2ED9EC,0x1B0CB1,0x000000,0,0,0,0,0,0,0,0,0)];
/** Float antialias table csa_table[8][4]. */
export const csaTableFloat:readonly Float32Array[]=[
 [8.574929237365722656e-01,-5.144957900047302246e-01,3.429971337318420410e-01,-1.371988654136657715e+00],
 [8.817420005798339844e-01,-4.717319905757904053e-01,4.100100100040435791e-01,-1.353474020957946777e+00],
 [9.496286511421203613e-01,-3.133774697780609131e-01,6.362511515617370605e-01,-1.263006091117858887e+00],
 [9.833145737648010254e-01,-1.819131970405578613e-01,8.014013767242431641e-01,-1.165227770805358887e+00],
 [9.955177903175354004e-01,-9.457419067621231079e-02,9.009436368942260742e-01,-1.090092062950134277e+00],
 [9.991605877876281738e-01,-4.096558317542076111e-02,9.581949710845947266e-01,-1.040126085281372070e+00],
 [9.998992085456848145e-01,-1.419856864959001541e-02,9.857006072998046875e-01,-1.014097809791564941e+00],
 [9.999931454658508301e-01,-3.699974622577428818e-03,9.962931871414184570e-01,-1.003693103790283203e+00]].map(row=>Float32Array.from(row,value=>f(value)));
export const csaTableFixed:readonly Int32Array[]=[
 [0x36E129F8,0xDF128056,0x15F3AA4E,0xA831565E],[0x386E75F2,0xE1CF24A5,0x1A3D9A97,0xA960AEB3],
 [0x3CC6B73A,0xEBF19FA6,0x28B856E0,0xAF2AE86C],[0x3EEEA054,0xF45B88BC,0x334A2910,0xB56CE868],
 [0x3FB6905C,0xF9F27F18,0x39A90F74,0xBA3BEEBC],[0x3FF23F20,0xFD60D1E4,0x3D531104,0xBD6E92C4],
 [0x3FFE5932,0xFF175EE4,0x3F15B816,0xBF1905B2],[0x3FFFE34A,0xFFC3612F,0x3FC34479,0xBFC37DE5]].map(row=>Int32Array.from(row,value=>value|0));

/** A Huffman code book decoded bit by bit. Children are stored as pairs; a
 * negative entry is a leaf (-1 - symbol), zero is an absent branch. */
export interface CodeBook {readonly tree:Int32Array}
function buildBook(entries:readonly {len:number;code:number;symbol:number}[]):CodeBook{
 const tree=new Int32Array(Math.max(4,entries.length*4+4));let used=2;
 for(const {len,code,symbol} of entries){
  let node=0;
  for(let bit=len-1;bit>=0;bit--){
   const slot=node+((code>>>bit)&1);
   if(bit===0){if(tree[slot]!==0)throw new Error('Invalid MP3 Huffman table');tree[slot]=-1-symbol;}
   else{if(tree[slot]!<0)throw new Error('Invalid MP3 Huffman table');if(tree[slot]===0){tree[slot]=used;used+=2;}node=tree[slot]!;}
  }
 }
 return {tree};
}
/** ff_vlc_init_tables_from_lengths: codes are assigned in list order. */
function fromLengths(lens:Uint8Array,symbols:readonly number[]):CodeBook{
 const entries=[];let code=0n;
 for(let i=0;i<lens.length;i++){const len=lens[i]!;entries.push({len,code:Number(code>>BigInt(32-len)),symbol:symbols[i]!});code+=1n<<BigInt(32-len);}
 if(code!==1n<<32n)throw new Error('Incomplete MP3 Huffman table');
 return buildBook(entries);
}
/** ff_huff_vlc[1..15] with the decoder's symbol packing (x<<5 | (x&&y)<<4 | y). */
export const huffBooks:readonly (CodeBook|null)[]=(()=>{
 const books:(CodeBook|null)[]=[null];let offset=0;
 for(let i=0;i<15;i++){
  const count=mpaHuffSizesMinusOne[i]!+1,symbols=[];
  for(let j=0;j<count;j++){const value=mpaHuffSymbols[offset+j]!,high=value&0xf0,low=value&0xf;symbols.push(high<<1|((high&&low)?16:0)|low);}
  books.push(fromLengths(mpaHuffLens.subarray(offset,offset+count),symbols));offset+=count;
 }
 return books;
})();
export const quadBooks:readonly CodeBook[]=[0,1].map(i=>buildBook(mpaQuadCodes[i]!.map((code,symbol)=>({len:mpaQuadBits[i]![symbol]!,code,symbol}))));
