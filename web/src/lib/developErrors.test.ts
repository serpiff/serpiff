import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { en } from '../i18n/en';
import { developCreateErrorMark, developCreateFailureReason, existingSessionErrorMark } from './developErrors';

const t = (key: string) => (en as Record<string, string>)[key] ?? key;
const isDevelop = (id: number) => id === 4;
const conflict = new ApiError(409, 'a session for branch x already exists', 4);
const ctx = { isPr: false, branch: 'x', path: '/w/x', isDevelopSession: isDevelop, t };

describe('existingSessionErrorMark (§59 「既存のセッションが Develop のものだったとき」)', () => {
  it('a Develop id says the Develop list, a Review id and one not in the cache say Review', () => {
    expect(existingSessionErrorMark(4, isDevelop)).toEqual({ key: 'develop.error.sessionInDevelop' });
    expect(existingSessionErrorMark(5, isDevelop)).toEqual({ key: 'develop.error.sessionInReview' });
    expect(existingSessionErrorMark(4, undefined)).toEqual({ key: 'develop.error.sessionInReview' });
  });
});

describe('a 409 with existing_session_id', () => {
  it('the dialog line follows the session kind', () => {
    expect(developCreateErrorMark(conflict, ctx)).toEqual({ key: 'develop.error.sessionInDevelop' });
    expect(developCreateErrorMark(new ApiError(409, 'm', 5), ctx)).toEqual({ key: 'develop.error.sessionInReview' });
    expect(developCreateErrorMark(conflict, { ...ctx, isDevelopSession: undefined })).toEqual({ key: 'develop.error.sessionInReview' });
  });

  it('the toast reason is the dialog text', () => {
    expect(developCreateFailureReason(conflict, ctx)).toBe(en['develop.error.sessionInDevelop']);
    expect(developCreateFailureReason(new ApiError(409, 'm', 5), ctx)).toBe(en['develop.error.sessionInReview']);
  });
});

describe('unborn_head (§79)', () => {
  const unborn = new ApiError(409, 'm', undefined, undefined, undefined, undefined, 'unborn_head');
  it('says the repository has no commits yet, in the dialog and in the toast', () => {
    expect(developCreateErrorMark(unborn, ctx)).toEqual({ key: 'develop.error.unbornHead' });
    expect(developCreateFailureReason(unborn, ctx)).toBe(en['develop.error.unbornHead']);
  });
});
