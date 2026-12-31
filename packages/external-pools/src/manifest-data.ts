import { parseManifest, type PoolManifest } from './manifest.js';

const PP_README = 'https://raw.githubusercontent.com/0xbow-io/privacy-pools-core/main/packages/sdk/README.md';
const RG_MODELS = 'https://raw.githubusercontent.com/Railgun-Community/shared-models/main/src/models/network-config.ts';

/**
 * Pinned testnet manifest (retrieved 2026-10-21).
 *
 * - Privacy Pools (V1, Ethereum Sepolia, updated 2026-12-30): a third-party deployment whose runtime code
 *   equals a build of `0xbow-io/privacy-pools-core` 6f82c0b. Code hashes were read from two independent public
 *   RPCs at finalized block 12441269 and agree. ETH and Circle USDC pools only. No Base Sepolia deployment was
 *   found. Circuit SHA-256 digests are copied from the SDK README of `@0xbow/privacy-pools-core-sdk` 1.5.0.
 * - Railgun Sepolia: proxy and relay-adapt addresses are copied from `shared-models` `network-config.ts`
 *   [verified in that file]; runtime code hashes could NOT be read (no RPC egress in the build sandbox),
 *   so the entry stays `unverified` until an operator fills `codeHashes` from a trusted RPC.
 *   Base Sepolia is not a Railgun network in shared-models, so no entry exists [verified by absence].
 *
 * @security Never infer addresses from RPC or SDK defaults (EP-GEN-3). Promote an entry to `verified`
 *   only with code hashes read from a node you trust.
 */
export const TESTNET_MANIFEST: PoolManifest = parseManifest({
  schema: 1,
  retrieved: '2026-10-21',
  entries: [
    {
      route: 'privacy-pools',
      chainId: 11155111,
      status: 'verified',
      contracts: {
        entrypoint: '0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB',
        entrypointImpl: '0x457F219308Fd4f06ffb39dc7B532a51B1580F58b',
        'pool:native': '0x644d5A2554d36e27509254F32ccfeBe8cd58861f',
        'pool:0x1c7d4b196cb0c7b01d743fbc6116a902379c7238': '0x0b062Fe33c4f1592D8EA63f9a0177FcA44374C0f',
        withdrawalVerifier: '0x822f33Ed5Ac1d33ceed4EEC60A99b06e5053A00a',
        ragequitVerifier: '0xb4b9cE9aEbD6A2C82A7ba5B64E33Cc7Fb6eC1b60',
      },
      codeHashes: {
        entrypoint: '0xf15a07c54ab3420101c38795fc919a27ffb05f1a0049070ba3b8f10bae32af97',
        entrypointImpl: '0x912bb4cd8b30434861eb5b3dfed3a38fe4cfc6004f2321994073ec0288d29efe',
        'pool:native': '0xd01724d2a831dc90c77eb5f9efacdf4d1642e8fb2722bf580ca0872c8c12e6d7',
        'pool:0x1c7d4b196cb0c7b01d743fbc6116a902379c7238': '0x470e94353e65e0cf1723dc56a86dd4b9ed3e0d29a20dca2a69a4ee1d5368f1be',
        withdrawalVerifier: '0x54515096fff858166d381897047ecf92c8b6a595c01416cafa7b9b608670ab67',
        ragequitVerifier: '0x1045f87f241bb626b24e0156a478cc0a1d018ad7850c728fd93f10c4b03b27cd',
      },
      artifactSha256: {
        'commitment.wasm': '254d2130607182fd6fd1aee67971526b13cfe178c88e360da96dce92663828d8',
        'commitment.vkey': '7d48b4eb3dedc12fb774348287b587f0c18c3c7254cd60e9cf0f8b3636a570d8',
        'commitment.zkey': '494ae92d64098fda2a5649690ddc5821fcd7449ca5fe8ef99ee7447544d7e1f3',
        'withdraw.wasm': '36cda22791def3d520a55c0fc808369cd5849532a75fab65686e666ed3d55c10',
        'withdraw.vkey': '666bd0983b20c1611543b04f7712e067fbe8cad69f07ada8a310837ff398d21e',
        'withdraw.zkey': '2a893b42174c813566e5c40c715a8b90cd49fc4ecf384e3a6024158c3d6de677',
      },
      relayers: ['https://testnet-relayer.privacypools.com', 'https://fastrelay.xyz'],
      deploymentBlock: 8461453,
      sources: [
        PP_README,
        'https://github.com/0xbow-io/privacy-pools-core/tree/6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a',
        'eth_getCode via ethereum-sepolia-rpc.publicnode.com and sepolia.drpc.org, finalized block 12441269',
      ],
      notes: 'Third-party testnet deployment, experimental, not audited by GhostPay. The Entrypoint is an upgradeable proxy: a new implementation fails closed until the pin is reviewed. Relayer and ASP availability is not guaranteed.',
    },
    {
      route: 'railgun',
      chainId: 11155111,
      status: 'unverified',
      contracts: {
        proxy: '0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea',
        relayAdapt: '0x7e3d929EbD5bDC84d02Bd3205c777578f33A214D',
        wrappedBaseToken: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
      },
      codeHashes: {},
      deploymentBlock: 5784866,
      sources: [RG_MODELS],
      notes: 'Addresses from shared-models; code hashes UNVERIFIED (no RPC egress). PPOI node and broadcaster liveness UNVERIFIED.',
    },
  ],
});
