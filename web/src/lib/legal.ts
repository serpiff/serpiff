// The EULA and the privacy policy (docs/design.md §22 「使用許諾契約書とプライバシー
// ポリシーへの同意」). The texts are the repository's `legal/*.md`, imported raw at
// build time; the server embeds the same files (`serpiff_core::consent`), so a
// version never differs between the two. A version is the number on the text's
// `第N版（…）` line.

import eulaText from '../../../legal/EULA.md?raw';
import privacyText from '../../../legal/PRIVACY.md?raw';

export type LegalDoc = 'eula' | 'privacy';

export const LEGAL_DOCS: readonly LegalDoc[] = ['eula', 'privacy'];

/** The title of each document: the window title and the heading in the dialog. */
export const LEGAL_TITLES: Record<LegalDoc, string> = {
  eula: '使用許諾契約書',
  privacy: 'プライバシーポリシー',
};

/** The text of each document. */
export const LEGAL_TEXTS: Record<LegalDoc, string> = {
  eula: eulaText,
  privacy: privacyText,
};

/** The version on the first `第N版` line of `text`, or `null` when there is no such line. */
export function parseLegalVersion(text: string): number | null {
  // Like `serpiff_core::consent::parse_version`: the first line that is `第<digits>版…` decides;
  // other lines starting with 第 (`第 5 条`, `第x版`) are skipped.
  for (const line of text.split('\n')) {
    const match = /^第(\d+)版/.exec(line.trim());
    if (match) {
      // Like Rust's u32 parse: too big is null, and the next line is not tried.
      const n = Number(match[1]);
      return Number.isSafeInteger(n) && n <= 0xffff_ffff ? n : null;
    }
  }
  return null;
}

/** The current version of a document; throws when its text has no version line (the tests keep that from shipping). */
export function legalVersion(doc: LegalDoc): number {
  const version = parseLegalVersion(LEGAL_TEXTS[doc]);
  if (version === null) throw new Error(`legal/${doc} has no "第N版" line`);
  return version;
}

/** `?doc=eula` / `?doc=privacy` from a query string; `null` for anything else. */
export function parseLegalDoc(search: string): LegalDoc | null {
  const value = new URLSearchParams(search).get('doc');
  return value === 'eula' || value === 'privacy' ? value : null;
}
