import type { OwnerApprovalRecord } from '@ghostpay/settlement-provider';

/**
 * Owner approvals that are part of the build. There is none, and there is no verifier for one: a public network needs an owner
 * decision first. The local test chain takes its synthetic approval from the local config (`local-config.ts`).
 */
export const RAILGUN_OWNER_APPROVALS: readonly OwnerApprovalRecord[] = Object.freeze([]);
