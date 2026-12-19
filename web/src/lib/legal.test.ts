import { describe, expect, it } from 'vitest';

import { LEGAL_DOCS, legalVersion, parseLegalDoc, parseLegalVersion } from './legal';

describe('parseLegalVersion', () => {
  it('reads the number on the 第N版 line', () => {
    expect(parseLegalVersion('# t\n\n第3版（2026-10-07）\n')).toBe(3);
    expect(parseLegalVersion('第12版')).toBe(12);
    expect(parseLegalVersion('  第4版（制定日）')).toBe(4);
    expect(parseLegalVersion('第2版（2026年10月10日制定、2026年10月16日改定）')).toBe(2);
  });

  it('is null without a readable version line', () => {
    expect(parseLegalVersion('# t\nno version\n')).toBeNull();
    // The old `版: N` form is not read.
    expect(parseLegalVersion('版: 1（2026 年 10 月 10 日制定）')).toBeNull();
    // Lines that merely start with 第 are skipped.
    expect(parseLegalVersion('第 5 条\n第x版\n第1章')).toBeNull();
    expect(parseLegalVersion('第 5 条 定義\n第x版\n第1章\n第2版')).toBe(2);
    // Too big for u32: null, and the next line is not tried (same as the Rust test).
    expect(parseLegalVersion('第99999999999版\n第2版')).toBeNull();
    // The first 第N版 line decides.
    expect(parseLegalVersion('第1版\n第2版')).toBe(1);
  });
});

describe('the bundled documents', () => {
  it('each has a readable version', () => {
    for (const doc of LEGAL_DOCS) expect(legalVersion(doc)).toBeGreaterThanOrEqual(1);
  });
});

describe('parseLegalDoc', () => {
  it('accepts the two documents only', () => {
    expect(parseLegalDoc('?doc=eula')).toBe('eula');
    expect(parseLegalDoc('?doc=privacy')).toBe('privacy');
    expect(parseLegalDoc('?doc=other')).toBeNull();
    expect(parseLegalDoc('')).toBeNull();
  });
});
