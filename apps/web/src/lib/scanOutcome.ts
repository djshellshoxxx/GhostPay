import type { runScan } from './scanClient';

type Result = Awaited<ReturnType<typeof runScan>>;

/**
 * The scanner can return normally after withholding a page or failing to replay saved observations.
 * Keep the verified rows, but don't grant the actions or success indicators of a clean run.
 */
export function scanOutcome(result: Result, { cancelled, persistenceIssue }: { cancelled: boolean; persistenceIssue: boolean }) {
  if (cancelled) return { status: 'cancelled', summary: 'scan.done.cancelled', announcement: 'scan.done.cancelledEarly' } as const;
  if (result.limitReached) return { status: 'limit', summary: 'scan.done.limit', announcement: 'scan.announce.limit' } as const;
  if (persistenceIssue || result.discrepancies.length > 0 || (result.backlog ?? 0) > 0 ||
      result.secondaryLag !== undefined || (result.unreplayedBlocks?.length ?? 0) > 0) {
    // The cause already has a dedicated warning or alert. Keep the source note and any indexer caveat.
    return { status: 'incomplete' } as const;
  }
  return { status: 'finished', summary: 'scan.done.finished', announcement: 'scan.announce.finished' } as const;
}
