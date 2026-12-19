// Text of the consent screen (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」).

import type { ConsentStatus } from '../api/consent';
import { LEGAL_TITLES } from './legal';

/** One line per document whose version moved since the last agreement. */
export function changedLines(status: ConsentStatus): string[] {
  const { accepted } = status;
  if (accepted === null) return [];
  const lines: string[] = [];
  if (accepted.eula_version !== status.eula_version) {
    lines.push(`${LEGAL_TITLES.eula}が第${accepted.eula_version}版から第${status.eula_version}版に変わりました`);
  }
  if (accepted.privacy_version !== status.privacy_version) {
    lines.push(`${LEGAL_TITLES.privacy}が第${accepted.privacy_version}版から第${status.privacy_version}版に変わりました`);
  }
  return lines;
}
