// The footer's "Synced 2m ago" (docs/design.md §38): which `polled_at` wins, and the text.

import type { SessionInfo } from '../api/types';
import type { T } from '../i18n';
import { relativeTime } from './relativeTime';

/** The later of two RFC 3339 times (`null` is older than any time). An unparseable one loses to a
 * parseable one; on a tie `a` stays. */
export function newerPolledAt(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(tb)) return a;
  if (Number.isNaN(ta)) return b;
  return tb > ta ? b : a;
}

export interface SyncedLabel {
  text: string;
  /** Absolute time for the hover (`null` when there is none). */
  title: string | null;
  /** `Auto-update off` is drawn fainter. */
  faint: boolean;
}

/** What the footer says about the last sync (`t` words the relative time, `lang` the absolute one): `Auto-update off` when the poller does not follow the
 * session, `Not synced yet` before the first poll, else `Synced <relative>`. */
export function syncedLabel(info: Pick<SessionInfo, 'auto_update' | 'polled_at'>, now: Date, t: T, lang: string): SyncedLabel {
  if (!info.auto_update) return { text: t('diff.footer.autoUpdateOff'), title: null, faint: true };
  if (info.polled_at === null) return { text: t('diff.footer.notSynced'), title: null, faint: false };
  const rel = relativeTime(info.polled_at, t, now);
  if (rel === '') return { text: t('diff.footer.notSynced'), title: null, faint: false };
  const title = new Date(info.polled_at).toLocaleString(lang);
  return { text: t('diff.footer.synced', { rel }), title, faint: false };
}
