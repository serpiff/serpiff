import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { PrCandidate } from '../api/types';
import {
  classifyPromoteFailure,
  dismissFailureMessage,
  prPromoteChipText,
  prPromoteExistingSessionId,
  prPromoteHeading,
} from './prPromoteNotice';
import { translator } from '../i18n';

const t = translator('en');

const CANDIDATE: PrCandidate = { number: 12, title: 'Fix the parser', existing_session_id: null };
const TAKEN: PrCandidate = { ...CANDIDATE, existing_session_id: 7 };

describe('prPromoteHeading', () => {
  it('says the PR was opened for this branch', () => {
    expect(prPromoteHeading(CANDIDATE, t)).toBe('PR #12 was opened for this branch');
    expect(prPromoteChipText(CANDIDATE, t)).toBe('PR #12 was opened for this branch');
  });

  it('says the PR is already open in another session when one exists', () => {
    expect(prPromoteHeading(TAKEN, t)).toBe('PR #12 is already open in another session');
  });

  it('follows an explicitly given existing session over the candidate', () => {
    expect(prPromoteHeading(CANDIDATE, t, 3)).toBe('PR #12 is already open in another session');
  });
});

describe('prPromoteExistingSessionId', () => {
  it('is null with neither', () => {
    expect(prPromoteExistingSessionId(CANDIDATE, null)).toBeNull();
  });

  it('uses the id from a 409 before the session is refetched', () => {
    expect(prPromoteExistingSessionId(CANDIDATE, 5)).toBe(5);
  });

  it('prefers the server candidate once refetched', () => {
    expect(prPromoteExistingSessionId(TAKEN, 5)).toBe(7);
  });
});

describe('classifyPromoteFailure', () => {
  it('turns a 409 with existing_session_id into "open that session"', () => {
    expect(classifyPromoteFailure(new ApiError(409, 'PR #12 already has a session', 9), t)).toEqual({
      kind: 'existing',
      sessionId: 9,
    });
  });

  it('refetches on any other 409 (the candidate changed)', () => {
    expect(classifyPromoteFailure(new ApiError(409, 'not the candidate'), t)).toEqual({ kind: 'refetch', message: 'not the candidate' });
  });

  it('treats a clone_missing 409 as a plain error, not a refetch', () => {
    const err = new ApiError(409, 'local clone not found: /h/r', undefined, undefined, undefined, undefined, 'clone_missing');
    expect(classifyPromoteFailure(err, t)).toEqual({ kind: 'error', message: 'local clone not found: /h/r' });
  });

  it('shows the message for a non-409 failure such as a 500', () => {
    expect(classifyPromoteFailure(new ApiError(500, 'failed to fetch the PR base'), t)).toEqual({
      kind: 'error',
      message: 'failed to fetch the PR base',
    });
  });

  it('does not treat an existing_session_id on a non-409 as a conflict', () => {
    expect(classifyPromoteFailure(new ApiError(500, 'boom', 9), t)).toEqual({ kind: 'error', message: 'boom' });
  });

  it('falls back to a generic message for a non-Error throw', () => {
    expect(classifyPromoteFailure('nope', t)).toEqual({ kind: 'error', message: 'Failed to switch to the PR.' });
  });
});

describe('dismissFailureMessage', () => {
  it('uses the error message, or a fallback', () => {
    expect(dismissFailureMessage(new ApiError(500, 'disk full'), t)).toBe('disk full');
    expect(dismissFailureMessage(null, t)).toBe('Failed to keep the branch session.');
  });
});
