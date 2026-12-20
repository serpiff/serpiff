// `GET /api/whats-new` (docs/design.md §17 「更新の後の変更点の表示」).

import { apiGet } from './client';
import type { WhatsNewResponse } from './types';

/**
 * The version the app was just updated to, or `null`. The server answers once (then 204); 404 is
 * `serpiffd serve`. Every failure is `null` too: nothing to show, and no toast for it.
 */
export async function fetchWhatsNew(): Promise<string | null> {
  try {
    const res = await apiGet<WhatsNewResponse | undefined>('/api/whats-new');
    return typeof res?.version === 'string' && res.version !== '' ? res.version : null;
  } catch {
    return null;
  }
}
