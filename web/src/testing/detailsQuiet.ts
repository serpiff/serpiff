// Test and story support (not used by the app): the "nothing here" values of the Details sections added by Issue #1057 (docs/design.md §56): no closing
// Issues, a plain unsubscribed state, no participants, not locked. Fixtures and tests spread this into a
// `DetailsInfo` so that they only write the sections they are about.

import type { DetailsInfo } from '../api/types';

export const DETAILS_QUIET: Pick<DetailsInfo, 'development' | 'subscription' | 'participants' | 'lock'> = {
  development: { repo: 'noi/serpiff', issues: [], total_count: 0 },
  subscription: { state: 'unsubscribed', viewer_can_subscribe: true },
  participants: { users: [], total_count: 0 },
  lock: { locked: false, reason: null },
};
