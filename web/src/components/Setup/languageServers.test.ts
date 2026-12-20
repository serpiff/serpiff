import { describe, expect, it } from 'vitest';

import { SETUP_OK, withDotnetRuntimeMissing, withLanguage } from '../../../.storybook/fixtures';
import { translator } from '../../i18n';
import { allLanguageServersOk, languageServerLabels, languageServerRows, splitInTwoColumns } from './languageServers';

describe('languageServerRows', () => {
  it('lists every language by name', () => {
    const rows = languageServerRows(SETUP_OK);
    expect(rows.map((r) => r.name)).toEqual(['C#', 'Go', 'Java', 'Kotlin', 'Python', 'Rust', 'Swift', 'TypeScript']);
  });

  it('carries the state, version and whether serpiff can install it', () => {
    const rows = languageServerRows(withLanguage(SETUP_OK, 'go', 'missing'));
    expect(rows.find((r) => r.id === 'go')).toMatchObject({
      server: 'gopls',
      state: 'missing',
      version: null,
      installSupported: true,
    });
    expect(rows.find((r) => r.id === 'swift')).toMatchObject({ installSupported: false, version: '6.0.2' });
  });

  it('carries missing_reason (docs/design.md §8 "C#")', () => {
    const rows = languageServerRows(withDotnetRuntimeMissing(SETUP_OK));
    expect(rows.find((r) => r.id === 'csharp')).toMatchObject({ state: 'missing', missingReason: 'dotnet_runtime', installSupported: true });
    expect(rows.find((r) => r.id === 'go')?.missingReason).toBeNull();
    expect(languageServerRows(withLanguage(SETUP_OK, 'csharp', 'missing')).find((r) => r.id === 'csharp')?.missingReason).toBeNull();
  });
});

describe('expired (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ")', () => {
  it('is carried to the row; false everywhere else', () => {
    const info = withLanguage(SETUP_OK, 'kotlin', 'ok', '271.2085.0-EAP');
    info.languages.kotlin = { ...info.languages.kotlin!, expired: true };
    const rows = languageServerRows(info);
    expect(rows.find((r) => r.id === 'kotlin')).toMatchObject({ state: 'ok', expired: true });
    expect(rows.filter((r) => r.expired).map((r) => r.id)).toEqual(['kotlin']);
  });

  it('words the state, with the version when there is one', () => {
    const en = languageServerLabels(translator('en'));
    expect(en.expired('271.2085.0-EAP')).toBe('Expired (271.2085.0-EAP)');
    expect(en.expired(null)).toBe('Expired');
    const ja = languageServerLabels(translator('ja'));
    expect(ja.expired('271.2085.0-EAP')).toBe('期限切れ（271.2085.0-EAP）');
    expect(ja.expired(null)).toBe('期限切れ');
  });
});

describe('splitInTwoColumns', () => {
  it('puts the first half, rounded up, on the left', () => {
    expect(splitInTwoColumns([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10],
    ]);
    expect(splitInTwoColumns([1, 2, 3])).toEqual([[1, 2], [3]]);
    expect(splitInTwoColumns([])).toEqual([[], []]);
  });
});

describe('allLanguageServersOk', () => {
  it('is true only when every language is ok', () => {
    expect(allLanguageServersOk(SETUP_OK)).toBe(true);
    expect(allLanguageServersOk(withLanguage(SETUP_OK, 'go', 'missing'))).toBe(false);
    expect(allLanguageServersOk(withLanguage(SETUP_OK, 'typescript', 'too_old', '4.0.0'))).toBe(false);
    expect(allLanguageServersOk(withLanguage(SETUP_OK, 'rust', 'disabled'))).toBe(false);
  });

  it('does not skip on an empty map', () => {
    expect(allLanguageServersOk({ ...SETUP_OK, languages: {} })).toBe(false);
  });
});

describe('the .NET runtime words', () => {
  const en = languageServerLabels(translator('en'));
  const ja = languageServerLabels(translator('ja'));

  it('says it in English', () => {
    expect(en.dotnetNeeded).toBe('.NET 10 needed');
    expect(en.dotnetHowToAria).toBe('How to install .NET SDK (external site)');
    expect(en.dotnetHint('roslyn-language-server')).toBe(
      'roslyn-language-server is installed but needs the .NET 10 runtime. Install .NET SDK 10 or later, then Re-check.',
    );
  });

  it('says it in Japanese, with no space around English or digits', () => {
    expect(ja.dotnetNeeded).toBe('.NET 10が必要');
    expect(ja.dotnetHowToAria).toBe('.NET SDKの入れ方（外部サイト）');
    expect(ja.dotnetHint('roslyn-language-server')).toBe(
      'roslyn-language-serverは入っていますが、動かすには.NET 10のランタイムが要ります。.NET SDK 10以上を入れてから、再チェックしてください',
    );
  });
});
