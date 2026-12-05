import { expect, it } from 'vitest';
import type { SearchCandidate } from '@forexplore/contracts';
import { restoreReviewedRetrieval } from './reviewed-retrieval';

const requirement = 'Expose a public calendar parser.';
const candidates = [{ id: 'candidate-a' }] as SearchCandidate[];
const decision = { selected: [], candidateIds: [], responsibilities: ['parse'], candidates: [], proposed: [],
  rejected: [], missingResponsibilities: ['parse'] };

it.each([true, false])('restores a persisted empty search without a ranking decision (automatic=%s)', automatic => {
  const saved = JSON.parse(JSON.stringify({ requirement, retrievalCandidates: [] }));
  expect(restoreReviewedRetrieval(saved, requirement, automatic)).toEqual({ candidates: [], decision: undefined });
  expect(() => restoreReviewedRetrieval({ requirement }, requirement, automatic)).toThrow('no saved retrieval');
  expect(() => restoreReviewedRetrieval(saved, 'other contract', automatic)).toThrow('current module requirement');
});

it('still requires the original ranking decision for nonempty automatic previews and preserves an explicit zero selection', () => {
  const reviewed = { requirement, retrievalCandidates: candidates };
  expect(() => restoreReviewedRetrieval(reviewed, requirement, true)).toThrow('no automatic reference decision');
  expect(restoreReviewedRetrieval(reviewed, requirement, false)).toEqual({ candidates, decision: undefined });
  expect(restoreReviewedRetrieval({ ...reviewed, referenceSelection: decision }, requirement, true)).toEqual({ candidates, decision });
});
