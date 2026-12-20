import { useCan } from '../../lib/useCan';
import { isApp, openNewWindow } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { AppModeToggle } from './AppModeToggle';
import { OpenInNewWindowButton } from './OpenInNewWindowButton';
import { OpeningIndicator } from './OpeningIndicator';

/** `AppModeToggle` on the store's `appMode` (docs/design.md §59): what every header bar puts at its left end.
 * In the app, while this is the only window (`fixedMode` is null) and the app can open a second one (macOS only, §109: it says so in its
 * answer to `window_role`), the `Open … in New Window` button follows it (§89 「画面の中の入口」); with two windows, in a browser and on
 * Windows, there is none.
 * `OpeningIndicator` follows as a sibling (§7「セッションを開く間の表示」), so each bar's own gap spaces it. */
export function HeaderModeToggle() {
  const mode = useAppStore((s) => s.appMode);
  const setMode = useAppStore((s) => s.setAppMode);
  const canOpenNewWindow = useAppStore((s) => s.canOpenNewWindow);
  const alone = useAppStore((s) => s.fixedMode === null) && canOpenNewWindow && isApp();
  // Offered from outside too (§98). The narrow screen has it too (§98): `NarrowList`'s top row, the narrow home and the narrow Develop's list.
  const canToggle = useCan('developMode');
  if (!canToggle) return <OpeningIndicator />;
  return (
    <>
      <AppModeToggle mode={mode} onChange={setMode} />
      {alone && <OpenInNewWindowButton mode={mode} onOpen={() => openNewWindow(mode)} />}
      <OpeningIndicator />
    </>
  );
}
