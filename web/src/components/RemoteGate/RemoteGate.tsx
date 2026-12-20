import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { getRemoteToken, setRemoteToken, subscribeRemoteToken } from '../../api/token';
import { clearCapturedPairingCode, getCapturedPairingCode, isRemoteMode } from '../../lib/remoteAccess';
import { PairingScreen } from '../PairingScreen/PairingScreen';

/**
 * Wraps what needs the server (docs/design.md §91 「認証」): in remote mode (the page is a `*.ts.net` one, i.e. the
 * phone's) with no device token, draws the pairing screen instead. A 401 anywhere (`client.ts` drops the token) comes
 * back here, so a device revoked on the Mac lands on the pairing screen. Everywhere else it is a plain pass-through.
 *
 * The children are unmounted while the screen is up, so no query or event stream keeps asking with a dead token, and the
 * query cache is emptied so nothing read under the old device outlives it.
 */
export function RemoteGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const token = useSyncExternalStore(subscribeRemoteToken, getRemoteToken);
  const remote = isRemoteMode();
  const needsPairing = remote && token === null;
  useEffect(() => {
    if (!needsPairing) return;
    void qc.cancelQueries();
    qc.clear();
  }, [needsPairing, qc]);
  if (needsPairing) {
    return (
      <PairingScreen
        initialCode={getCapturedPairingCode()}
        onPaired={(deviceToken) => {
          clearCapturedPairingCode();
          setRemoteToken(deviceToken);
        }}
      />
    );
  }
  return <>{children}</>;
}
