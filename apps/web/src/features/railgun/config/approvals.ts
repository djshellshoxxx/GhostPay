import type { OwnerApprovalRecord } from '@ghostpay/settlement-provider';

/**
 * Owner approvals that are part of the build. There is none, and there is no verifier for one: a public network needs an owner
 * decision first. The local test chain takes its synthetic approval from the local config (`local-config.ts`).
 *
 * No code reads this list, so an entry here approves nothing. It is there for the test that keeps it empty (RT-A03).
 */
export const RAILGUN_OWNER_APPROVALS: readonly OwnerApprovalRecord[] = Object.freeze([]);
