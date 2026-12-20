import { useEffect } from 'react';

import type { Notice } from '../../lib/headerNotices';
import { useAppStore } from '../../store';

/**
 * What the notices list needs besides the notices themselves: "keep off" of the language server trust row, and the one-shot request
 * `CallsTree`'s `Turn on…` raises to open that row (Issue #293). A request for this session with a trust row among the notices is
 * `trustOpenRequested` (the row clears it once it is open); any other request (another session, no trust row) opens nothing and is
 * cleared here. Shared by the `⚠ N` chip and by the narrow screen's "⋯" menu (docs/design.md §92).
 */
export function useNoticesWiring(sessionId: number, notices: readonly Notice[]) {
  const keepOffLspTrust = useAppStore((s) => s.keepOffLspTrust);
  const lspTrustOpenRequest = useAppStore((s) => s.lspTrustOpenRequest);
  const clearLspTrustOpenRequest = useAppStore((s) => s.clearLspTrustOpenRequest);
  const hasTrustRow = notices.some((n) => n.key === 'lspTrust');
  const trustOpenRequested = lspTrustOpenRequest?.sessionId === sessionId && hasTrustRow;
  useEffect(() => {
    if (lspTrustOpenRequest !== null && !trustOpenRequested) clearLspTrustOpenRequest();
  }, [lspTrustOpenRequest, trustOpenRequested, clearLspTrustOpenRequest]);
  return {
    onKeepOffLspTrust: () => keepOffLspTrust(sessionId),
    trustOpenRequested,
    onTrustOpenHandled: clearLspTrustOpenRequest,
  };
}
