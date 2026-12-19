import { describe, expect, it } from 'vitest';

import { decideAnswer } from './offlineDecision.ts';

describe('decideAnswer', () => {
  it('leaves anything but a page load alone', () => {
    expect(decideAnswer('cors', '/api/sessions', null)).toBe('network');
    expect(decideAnswer('no-cors', '/assets/a.js', 503)).toBe('network');
  });

  it('answers a failed page load with the offline page', () => {
    expect(decideAnswer('navigate', '/', null)).toBe('offline');
    expect(decideAnswer('navigate', '/api/x', null)).toBe('offline');
  });

  it('answers 502, 503 and 504 of a page with the offline page', () => {
    for (const status of [502, 503, 504]) expect(decideAnswer('navigate', '/', status)).toBe('offline');
  });

  it('lets other statuses through', () => {
    for (const status of [200, 304, 404, 500]) expect(decideAnswer('navigate', '/', status)).toBe('network');
  });

  it('keeps the status of a navigation to /api/', () => {
    for (const status of [502, 503, 504]) expect(decideAnswer('navigate', '/api/sessions/1', status)).toBe('network');
  });
});
