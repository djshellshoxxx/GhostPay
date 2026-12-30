import { UINT120_MAX, validateDescriptor, type ProviderDescriptor, type RuntimeFeature } from '@ghostpay/settlement-provider';
import { RAILGUN_PROVIDER_ID, RAILGUN_PROVIDER_VERSION, type RailgunDeployment } from '@ghostpay/settlement-railgun';

/** What the browser must have. */
export const RUNTIME_FEATURES: readonly RuntimeFeature[] = Object.freeze(['bigint', 'crypto-random', 'crypto-subtle', 'webassembly'] as const);

/**
 * What the RAILGUN provider says about itself. The start checks need it before the provider can be made, because the provider needs
 * the running runtime. One text is left out: the provider also names its SDK versions in `provenance`, and no file of the app names the SDK
 * (`ui/boundary.test.ts`). No check reads that text. A test compares all the rest with the descriptor of a real provider.
 */
export function railgunDescriptor(d: RailgunDeployment): ProviderDescriptor {
  return validateDescriptor({
    id: RAILGUN_PROVIDER_ID, family: 'railgun', version: RAILGUN_PROVIDER_VERSION, interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
    chainIds: [d.chainId], maxAmount: UINT120_MAX, eligibilityNotRequiredOn: d.poiRequired ? [] : [d.chainId],
    runtime: [...RUNTIME_FEATURES],
    requiredFeeKinds: { deposit: ['protocol-shield'], 'private-transfer': ['protocol-transfer'], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] },
    provenance: [`deployment ${d.id} (${d.status})`, ...d.provenance,
      'adapter ABI and checks transcribed from Railgun-Privacy/contract @36bcf5ed; the deployed implementation is named by the deployment entries above'],
  });
}
