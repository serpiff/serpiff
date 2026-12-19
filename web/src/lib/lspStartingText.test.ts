import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { errorPreparing, lspStartingLabel, lspStartingText } from './lspStartingText';
import { translator } from '../i18n';

const t = translator('en');

const err = (status: number, preparing?: string) =>
  new ApiError(status, 'm', undefined, undefined, 'starting', undefined, undefined, preparing);

describe('errorPreparing', () => {
  it('tells the commit worktree (true), the setup script ("setup") and neither (false) apart', () => {
    expect(errorPreparing(err(503, 'worktree'))).toBe(true);
    expect(errorPreparing(err(503, 'setup'))).toBe('setup');
    expect(errorPreparing(err(503))).toBe(false);
    expect(errorPreparing(err(500, 'setup'))).toBe(false);
    expect(errorPreparing(new Error('x'))).toBe(false);
  });
});

describe('lspStartingText / lspStartingLabel', () => {
  it('words each wait', () => {
    expect(lspStartingText(false, t)).toBe('Language server starting…');
    expect(lspStartingText(true, t)).toBe('Preparing worktree…');
    expect(lspStartingText('setup', t)).toBe('Running setup script…');
    expect(lspStartingLabel('setup', t)).toBe('Running setup script');
  });
});
