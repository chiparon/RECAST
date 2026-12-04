import { VerifierOutputLimitError } from '../../../services/translation-verifier/src/host/agent/output-limit-error';

export type ContractOutputLimitEvent = {
  stage: 'planning' | 'authoring' | 'review' | 'revision';
  itemCount?: number;
  willRetry: boolean;
};

export type ReportOutputLimit = (event: ContractOutputLimitEvent) => void;

export function reportContractOutputLimit(report: ReportOutputLimit | undefined, event: ContractOutputLimitEvent): void {
  try { report?.(event); } catch { /* Diagnostics must not interrupt recovery. */ }
}

/** Reserve both child requests before splitting, so an exhausted branch cannot starve its sibling. */
export async function recoverContractBatches<T, Result>(
  items: T[], options: { stage: ContractOutputLimitEvent['stage']; signal: AbortSignal; report?: ReportOutputLimit },
  request: (items: T[], compact: boolean) => Promise<Result>,
  deferred: (items: T[]) => Result,
): Promise<Result[]> {
  async function visit(batch: T[], compact: boolean, retries: number): Promise<Result[]> {
    options.signal.throwIfAborted();
    try {
      const result = await request(batch, compact);
      options.signal.throwIfAborted();
      return [result];
    } catch (error) {
      options.signal.throwIfAborted();
      if (!(error instanceof VerifierOutputLimitError)) throw error;
      const split = batch.length > 1 && retries >= 2;
      const retryCompact = !split && !compact && retries >= 1;
      reportContractOutputLimit(options.report, { stage: options.stage, itemCount: batch.length, willRetry: split || retryCompact });
      if (split) {
        const middle = Math.ceil(batch.length / 2);
        const left = Math.floor((retries - 2) / 2);
        return [...await visit(batch.slice(0, middle), true, left),
          ...await visit(batch.slice(middle), true, retries - 2 - left)];
      }
      if (retryCompact) return visit(batch, true, retries - 1);
      return [deferred(batch)];
    }
  }
  return visit(items, false, 14);
}
