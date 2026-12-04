import type { SearchCandidate } from '@forexplore/contracts';
import type { ImplementationReferenceSelection } from '../services/adaptation-service/src/reference-selection-policy.js';

type ReviewedModule = {
  requirement: string;
  retrievalCandidates?: SearchCandidate[];
  referenceSelection?: ImplementationReferenceSelection & { candidateIds: string[] };
};

/** An empty, successfully recorded search is replayable; an unfinished search
 * has no inventory. An automatic decision exists only when ranking ran. */
export function restoreReviewedRetrieval(reviewed: ReviewedModule | undefined, requirement: string, automatic: boolean) {
  if (reviewed?.requirement !== requirement || !Array.isArray(reviewed.retrievalCandidates)) {
    throw new Error('Reviewed Top4 does not match the current module requirement or has no saved retrieval result.');
  }
  const candidates = reviewed.retrievalCandidates;
  const decision = automatic ? reviewed.referenceSelection : undefined;
  if (automatic && candidates.length && !decision) throw new Error('Reviewed preview has no automatic reference decision');
  return { candidates, decision };
}
