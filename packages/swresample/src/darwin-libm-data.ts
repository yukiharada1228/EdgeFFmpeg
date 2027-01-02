// Binary64 constants read from the host libsystem_m.dylib (Libm-3312.1, macOS arm64e) that the pinned darwin-arm64
// reference links against, for the __sincos_stret and atan2 restatements in ./darwin-libm.ts (exp, exp2 and log there use its
// own tables). See ../../avfilter/NOTICE-COMPAND. Each string concatenates 16-hex-digit big-endian IEEE-754 bit patterns.
/** sin and cos kernel polynomials (6 and 7 coefficients), the pi/2 Cody-Waite reduction (2/pi and three parts) and the reduction bounds. */
export const sincosData=[
 '3de5d8fd1fd19ccdbe5ae5e5a9291f5d3ec71de3567d48a1bf2a01a019bfdf033f8111111110f7d0bfc5555555555548bda8fa49a0861a9b3e21ee9d7b4e3f05',
 'be927e4f7eac4bc63efa01a019c844f5bf56c16c16c14f913fa555555555554bbfe00000000000003fe45f306dc9c8833ff921fb544400003d868c234c4c0000',
 '3b298a2e037073453fe921fb54442d18412000013be57a40'
];
/** atan2: pi, pi/2, atan(1/2), atan(1/4), atan(1/8) (high, low), the odd kernel constants, pi/4 (high, low) and the rational kernel vectors. */
export const atan2Data=[
 '400921fb544400003d968c234c4c66293ff921fb544400003d868c234c4c66293fddac67056000003d9bb4f68adfc88c3fcf5b75f92c00003d701bac55b71e7c',
 '3fbfd5ba9aac00003d47b6e32c89798abfd555555555548fbc4027f9f7e28f033fb2c93f48b791733fe921fb544400003d768c234c4c66290000000000000000',
 'c000bd56e27c9fd43feb594d977876013ffaf261ae1512b63ff9e459e5bf3b17'
];
