import { NO_GITHUB_STATUS_RULES, updateGithubConnectionSchema } from '@throw/shared';
import { describe, expect, it } from 'vitest';
import { changesState, statusRuleSet, statusRulesOf, statusTrigger } from './statusRules';

const pr = (
  action: string | undefined,
  state: 'draft' | 'open' | 'merged' | 'closed',
  answered: 'draft' | 'open' | 'merged' | 'closed' | null = null,
  others: ('draft' | 'open' | 'merged' | 'closed')[] = [],
  previous = answered,
) => statusTrigger({ kind: 'pr', action, state, previous, answered, others });

describe('GitHub status triggers', () => {
  it('fire on the action that put a pull request in each state', () => {
    expect(pr('opened', 'draft')).toBe('prDraftOpened');
    expect(pr('converted_to_draft', 'draft', 'open')).toBe('prDraftOpened');
    expect(pr('opened', 'open')).toBe('prReadyForReview');
    expect(pr('ready_for_review', 'open', 'draft')).toBe('prReadyForReview');
    expect(pr('reopened', 'open', 'closed')).toBe('prReadyForReview');
    expect(pr('closed', 'merged', 'open')).toBe('prMerged');
    expect(pr('closed', 'closed', 'open')).toBe('prClosed');
    expect(
      statusTrigger({
        kind: 'issue',
        action: 'closed',
        state: 'closed',
        previous: 'open',
        answered: 'open',
        others: [],
      }),
    ).toBe('issueClosed');
  });

  it('do not fire when a delivery leaves the state as it was, or does not change state', () => {
    expect(pr('closed', 'merged', 'merged')).toBeNull();
    expect(pr('opened', 'open', 'open')).toBeNull();
    // An edited title that first links an open pull request links it without moving the task.
    expect(pr('edited', 'open')).toBeNull();
    expect(pr('synchronize', 'draft', null)).toBeNull();
    expect(pr('labeled', 'closed', 'open')).toBeNull();
    expect(pr(undefined, 'merged', 'open')).toBeNull();
    // An action whose state does not match the item is not trusted.
    expect(pr('ready_for_review', 'closed', 'open')).toBeNull();
    expect(
      statusTrigger({
        kind: 'issue',
        action: 'reopened',
        state: 'open',
        previous: 'closed',
        answered: 'closed',
        others: [],
      }),
    ).toBeNull();
    expect(pr('hasOwnProperty', 'open', 'draft')).toBeNull();
  });

  it('fire for the first change of state even when another delivery linked the item first', () => {
    // `labeled` or `assigned` linked a draft without answering it; `opened` then arrives.
    expect(pr('labeled', 'draft')).toBeNull();
    expect(pr('opened', 'draft', null, [], 'draft')).toBe('prDraftOpened');
    expect(pr('opened', 'open', null)).toBe('prReadyForReview');
    // A close that a non-state delivery already showed is still answered.
    expect(pr('closed', 'merged', 'open', [], 'merged')).toBe('prMerged');
  });

  it('never answer an opened twice, nor a late one after another change', () => {
    expect(pr('opened', 'draft', 'draft')).toBeNull();
    // `ready_for_review` was answered before the draft's `opened` arrived.
    expect(pr('opened', 'draft', 'open')).toBeNull();
    expect(pr('opened', 'draft', 'open', [], 'draft')).toBeNull();
    expect(pr('opened', 'open', 'closed')).toBeNull();
    expect(changesState({ kind: 'pr', action: 'opened', state: 'draft', answered: 'open' })).toBe(
      false,
    );
    // Other changes answer each time the state moves on.
    expect(pr('converted_to_draft', 'draft', 'open')).toBe('prDraftOpened');
    expect(pr('ready_for_review', 'open', 'draft')).toBe('prReadyForReview');
    expect(pr('reopened', 'draft', 'closed')).toBe('prDraftOpened');
  });

  it('answer an issue reopening without a rule, so its next close fires again', () => {
    const issue = (
      action: string,
      state: 'open' | 'closed',
      answered: 'open' | 'closed',
      previous = answered,
    ) => ({ kind: 'issue' as const, action, state, answered, previous });
    expect(changesState(issue('reopened', 'open', 'closed'))).toBe(true);
    expect(statusTrigger({ ...issue('reopened', 'open', 'closed'), others: [] })).toBeNull();
    expect(statusTrigger({ ...issue('closed', 'closed', 'open'), others: [] })).toBe('issueClosed');
    expect(statusTrigger({ ...issue('closed', 'closed', 'closed'), others: [] })).toBeNull();
    // `labeled` showed the issue open again, and its next close came before the `reopened`.
    expect(statusTrigger({ ...issue('closed', 'closed', 'closed', 'open'), others: [] })).toBe(
      'issueClosed',
    );
  });

  it('move a task with several pull requests only when the last open one closes', () => {
    expect(pr('closed', 'merged', 'open', ['open'])).toBeNull();
    expect(pr('closed', 'merged', 'open', ['draft'])).toBeNull();
    expect(pr('closed', 'merged', 'open', ['closed'])).toBe('prMerged');
    // The task's work merged in another pull request, so closing this one counts as merged.
    expect(pr('closed', 'closed', 'open', ['merged'])).toBe('prMerged');
    expect(pr('closed', 'closed', 'open', ['closed'])).toBe('prClosed');
    // A new draft does not pull a task back from review.
    expect(pr('opened', 'draft', null, ['open'])).toBeNull();
    expect(pr('opened', 'draft', null, ['merged'])).toBe('prDraftOpened');
    expect(pr('opened', 'open', null, ['draft'])).toBe('prReadyForReview');
    expect(
      statusTrigger({
        kind: 'issue',
        action: 'closed',
        state: 'closed',
        previous: 'open',
        answered: 'open',
        others: ['open'],
      }),
    ).toBeNull();
  });
});

describe('GitHub status rules', () => {
  it('map to their columns and back, changing only the rules a request names', () => {
    const merged = '019a0000-0000-7000-8000-000000000004';
    expect(statusRuleSet({ prMerged: merged, prClosed: null })).toEqual({
      prMergedStatusId: merged,
      prClosedStatusId: null,
    });
    expect(
      statusRulesOf({
        prDraftOpenedStatusId: null,
        prReadyForReviewStatusId: null,
        prMergedStatusId: merged,
        prClosedStatusId: null,
        issueClosedStatusId: null,
      }),
    ).toEqual({ ...NO_GITHUB_STATUS_RULES, prMerged: merged });
  });

  it('are validated as status ids, and unknown rules are refused', () => {
    expect(
      updateGithubConnectionSchema.safeParse({ statusRules: { prMerged: null } }).success,
    ).toBe(true);
    expect(
      updateGithubConnectionSchema.safeParse({ statusRules: { prMerged: 'done' } }).success,
    ).toBe(false);
    expect(updateGithubConnectionSchema.safeParse({ statusRules: { pushed: null } }).success).toBe(
      false,
    );
  });
});
