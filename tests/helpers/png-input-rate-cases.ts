export const pngInputRates=[
 {name:'integer',options:['-r','7'],generic:'25',demux:'7',decoded:'7'},
 {name:'fractional',options:['-r:v','30000/1001','-framerate','3'],generic:'3',demux:'30000/1001',decoded:'30000/1001'},
 {name:'last wins',options:['-r:v','7','-r:v:0','11'],generic:'25',demux:'11',decoded:'11'},
 {name:'audio selector',options:['-r:a','7'],generic:'25',demux:'7',decoded:'25'},
 {name:'unmatched video',options:['-r:v:1','7'],generic:'25',demux:'7',decoded:'25'},
 {name:'typed overrides generic',options:['-r','7','-framerate','3'],generic:'3',demux:'7',decoded:'7'},
] as const;
