// Pinned circuit files and SDK versions. The digests equal OFFICIAL_V2_ARTIFACTS of packages/settlement-railgun
// (test/build.test.mjs compares them). `vkey` is the SHA-256 of the raw vkey.json file.
export const RUNTIME_VERSION = '0.1.0';
export const SDK_PACKAGES = Object.freeze({ wallet: '@railgun-community/wallet', engine: '@railgun-community/engine', sharedModels: '@railgun-community/shared-models', snarkjs: 'snarkjs' });
export const ARTIFACTS = Object.freeze({
  '01x02': Object.freeze({
    wasm: '6ce87ddb4e33cff9564338a8b1f58047b22809e5d198f243c777d1aa4eaaa1e3',
    zkey: '8ef8e7abcfb5e60fb593d4d961657465f498435a0835adef05acc09534d7557b',
    vkey: '9369fa6ad3d7a1becf4b10cf4bd6a7eb83725cfb5cf75a08b191c5bc2cd479f4',
  }),
  '02x02': Object.freeze({
    wasm: '8595023762a3067b70960be81e1a983c1630c9900d4caef3d608b9d849568829',
    zkey: '47c279ec3fcc8bdcc7a2fb80078e38ba8ca3a7bbaa608967c3c3af82f1d454e5',
    vkey: '27ac4fc50fde0ca2dc62046f5f38715b6094676bcdbe4e2987875aba65cac620',
  }),
  '03x02': Object.freeze({
    wasm: '0a2f0c62013e02a9ef3a7dc08d0f470bd45a812fea598f3f9ced7b0612b85445',
    zkey: '9072c04e553fb2ec060362c533a590d1037e387017c8bb004da8e18c97676014',
    vkey: '7bad88c95fd760225e454750f51e82cbea46a6deae7f88fadd4cf9c13e7c1720',
  }),
});
