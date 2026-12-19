import { describe, expect, it } from 'vitest';

import { feedbackUrl } from './feedbackUrl';

describe('feedbackUrl', () => {
  it('opens the bug report form with version, os and launch', () => {
    const u = new URL(feedbackUrl('bug', { version: '1.2.3', os: '15.1', app: true }));
    expect(u.origin + u.pathname).toBe('https://github.com/serpiff/serpiff/issues/new');
    expect(u.searchParams.get('template')).toBe('bug_report.yml');
    expect(u.searchParams.get('version')).toBe('1.2.3');
    expect(u.searchParams.get('os')).toBe('15.1');
    expect(u.searchParams.get('launch')).toBe('app');
  });

  it('opens the feature request form with the same parameters', () => {
    const u = new URL(feedbackUrl('feature', { version: '1.2.3', os: '15.1', app: false }));
    expect(u.searchParams.get('template')).toBe('feature_request.yml');
    expect(u.searchParams.get('version')).toBe('1.2.3');
    expect(u.searchParams.get('launch')).toBe('serpiffd serve');
  });

  it('encodes the space in the launch value and prefills nothing else', () => {
    const url = feedbackUrl('bug', { version: '1.0.0-beta.1+x', os: '15.1 (24B83)', app: false });
    expect(url).toContain('launch=serpiffd+serve');
    expect(url).toContain('os=15.1+%2824B83%29');
    expect(url).toContain('version=1.0.0-beta.1%2Bx');
    expect([...new URL(url).searchParams.keys()].sort()).toEqual(['launch', 'os', 'template', 'version']);
  });

  it('leaves out version and os when unknown, keeping the form and launch', () => {
    for (const info of [{ app: true }, { version: null, os: null, app: true }, { version: '', os: undefined, app: true }]) {
      const u = new URL(feedbackUrl('bug', info));
      expect([...u.searchParams.keys()]).toEqual(['template', 'launch']);
    }
  });

  it('leaves out only the os when only it is unknown (an unreadable sw_vers)', () => {
    const u = new URL(feedbackUrl('bug', { version: '1.2.3', os: null, app: true }));
    expect(u.searchParams.has('os')).toBe(false);
    expect(u.searchParams.get('version')).toBe('1.2.3');
  });
});
