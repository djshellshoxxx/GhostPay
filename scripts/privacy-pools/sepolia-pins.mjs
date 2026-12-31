// What the deployed 0xbow Privacy Pools V1 contracts on Ethereum Sepolia are expected to be.
// Collected 2026-12-30 at a finalized block from two independent public RPCs; how each value was obtained is in
// docs/qualification/privacy-pools-v1/PROVENANCE.md. Change a value only together with new evidence.

export const PINS = Object.freeze({
  chainId: 11155111,
  upstream: { repo: '0xbow-io/privacy-pools-core', commit: '6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a' },
  build: {
    solc: '0.8.28+commit.7893614a',
    optimizerRuns: 10000,
    viaIR: false,
    evmVersion: 'cancun',
    bytecodeHash: 'none',
    cborMetadata: false,
    npm: {
      '@openzeppelin/contracts': '5.1.0',
      '@openzeppelin/contracts-upgradeable': '5.0.2',
      '@zk-kit/lean-imt.sol': '2.0.0',
      'poseidon-solidity': '0.0.5',
    },
  },
  deploymentBlock: { entrypoint: 8461453, ETH: 8461454, USDC: 8587064, USDT: 8587114 },
  entrypoint: {
    address: '0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB',
    codehash: '0xf15a07c54ab3420101c38795fc919a27ffb05f1a0049070ba3b8f10bae32af97',
  },
  implementation: {
    address: '0x457F219308Fd4f06ffb39dc7B532a51B1580F58b',
    codehash: '0x912bb4cd8b30434861eb5b3dfed3a38fe4cfc6004f2321994073ec0288d29efe',
  },
  verifiers: {
    withdraw: {
      address: '0x822f33Ed5Ac1d33ceed4EEC60A99b06e5053A00a',
      codehash: '0x54515096fff858166d381897047ecf92c8b6a595c01416cafa7b9b608670ab67',
      nPublic: 8,
    },
    commitment: {
      address: '0xb4b9cE9aEbD6A2C82A7ba5B64E33Cc7Fb6eC1b60',
      codehash: '0x1045f87f241bb626b24e0156a478cc0a1d018ad7850c728fd93f10c4b03b27cd',
      nPublic: 4,
    },
  },
  libraries: {
    PoseidonT3: {
      address: '0x8ffdA7Ed8B4aD98C2C34f54B76821711F4a6f2C5',
      codehash: '0x4add57adf71c731d63adc03c0d0cb5a99996e24e58d45641809dc6fb8a379372',
    },
    PoseidonT4: {
      address: '0xe393dd7287Db9982e6f845824854Baf8b8e823AF',
      codehash: '0x3398947113cbb65ddfd4bfc2357b43c777e8e04e9fbd674d8db463cc09767161',
    },
  },
  tokens: {
    USDC: {
      address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
      codehash: '0xcd3f29e2ea9c61dadd48bfeaf8b2884b6de9dfee7bf45329452c4c33d0868ceb',
    },
    USDT: {
      address: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0',
      codehash: '0xada27a4287f9171a4d23a4d5977c9a583d718906f6aa2d6d7f24739c397306f2',
    },
  },
  // Holds both OWNER_ROLE (can upgrade the Entrypoint) and ASP_POSTMAN (sets the ASP root): one key.
  owner: '0x696FE46495688fC9e99BAd2dAF2133B33de364eA',
  // GhostPay does not offer the USDT pool; it is checked because it is part of the same deployment.
  pools: {
    ETH: {
      address: '0x644d5A2554d36e27509254F32ccfeBe8cd58861f',
      asset: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
      scope: '13541713702858359530363969798588891965037210808099002426745892519913535247342',
      codehash: '0xd01724d2a831dc90c77eb5f9efacdf4d1642e8fb2722bf580ca0872c8c12e6d7',
      config: { minimumDepositAmount: '1000000000000000', vettingFeeBPS: '100', maxRelayFeeBPS: '100' },
    },
    USDC: {
      address: '0x0b062Fe33c4f1592D8EA63f9a0177FcA44374C0f',
      asset: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
      scope: '18021368285297593722986850677939473668942851500120722179451099768921996600282',
      codehash: '0x470e94353e65e0cf1723dc56a86dd4b9ed3e0d29a20dca2a69a4ee1d5368f1be',
      config: { minimumDepositAmount: '10000000', vettingFeeBPS: '100', maxRelayFeeBPS: '3000' },
    },
    USDT: {
      address: '0x6709277E170DEe3E54101cDb73a450E392ADfF54',
      asset: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0',
      scope: '9423591183392302543658559874370404687995075471172962430042059179876435583731',
      codehash: '0x2da4b26c512fbadd7574df31febc4e3b3cd9bc3b09cc3e3e974b39eb6b88eebc',
      config: { minimumDepositAmount: '10000000', vettingFeeBPS: '100', maxRelayFeeBPS: '3000' },
    },
  },
});
