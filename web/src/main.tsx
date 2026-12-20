import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { APP_DEFAULT_OPTIONS } from './api/queryDefaults';
import { captureTokenFromUrl } from './api/token';
import { windowFocusListener } from './api/windowFocus';
import { App } from './App';
import { AppDialogBridge } from './components/AppDialogBridge/AppDialogBridge';
import { ConfirmDialog } from './components/ConfirmDialog/ConfirmDialog';
import { StatusBarFill } from './components/StatusBarFill/StatusBarFill';
import { ConsentGate } from './components/ConsentGate/ConsentGate';
import { RemoteGate } from './components/RemoteGate/RemoteGate';
import { QuitResume } from './components/QuitResume/QuitResume';
import { PwaInstallBand } from './components/PwaInstallBand/PwaInstallBand';
import { UpdaterBridge } from './components/UpdaterBridge/UpdaterBridge';
import { trackWindowControls } from './lib/windowControls';
import { MODAL_PORTAL_ROOT_ID } from './lib/modalPortalRoot';
import { capturePairingCodeFromUrl, isRemoteMode } from './lib/remoteAccess';
import { LanguageBridge } from './i18n/LanguageBridge';
import './index.css';
import { installFileDropGuard } from './lib/fileDropGuard';
import { startAppLocalStorageSync } from './lib/appLocalStorageSync';
import { registerServiceWorker } from './lib/pwa';
import { installReviewHide } from './lib/reviewHide';
import { openRequestedSession } from './lib/sessionMode';
import { captureSessionFromUrl } from './lib/sessionParam';
import { capturePrFromUrl } from './lib/webPush';
import { APP_PREFS_CHANGED_EVENT, isApp, listenOwnEvent, loadAppPrefs, preloadInvoke, saveAppPrefs, saveLocalStorage } from './lib/tauri';
import { featuresQuery } from './api/queries';
import { startingWindowMode, startWindowRole } from './lib/windowRole';
import { startZoomKeys } from './lib/zoomKeys';
import { startAppPrefsSync, startStoreStorageSync, useAppStore } from './store';
// For its side effect only, and deliberately the very first thing this
// file does (docs/design.md §7 "テーマ"): sets `<html data-theme>` from the
// persisted `themePreference` before React renders anything, so the app
// never paints a frame in the wrong theme. See that module's own doc for
// why the ordering here matters.
import './lib/applyTheme';

// Must run before anything (a query, an SSE connection) calls
// `api/token.ts`'s `getToken()` — see that module's own doc, and
// docs/design.md §17 "起動トークン".
captureTokenFromUrl();

// Remote access (docs/design.md §91): a `*.ts.net` page is the phone's. `/pair#code=…` is read once here (and taken off the
// address), for the pairing screen. A saved Develop mode is kept as it is: a paired phone has Develop (§98).
if (isRemoteMode()) capturePairingCodeFromUrl();

// A file dropped outside the Claude chat must not take the page to it (docs/design.md §63).
installFileDropGuard();

// `?session=<id>` (`serpiffd serve`'s browser tab opened by `serp ... --open`, docs/design.md
// §30; the app switches in place on `serpiff:open` instead, §7) selects that
// session; the persisted selection has already been restored by the time the
// store module loaded, so this simply overrides it. An id with no session is
// cleared by `App`'s `StaleSessionGuard` like any stale selection in the Review mode;
// in the Develop mode `DevelopScreen` replaces it with the first worktree.
//
// The window's mode (docs/design.md §89) is applied before the first render, so that no effect runs for a mode the window is
// not in (`useOpenSession`'s `?open=1`, the Develop screen replacing a selection). `?mode=review|develop` is what the app puts
// on a window it opens; after a reload (the address no longer has it: the capture below removes it) the window's own
// `sessionStorage` has the mode it was in. Either wins over the persisted `appMode`, which sits in the localStorage the two
// windows share and is mostly the other window's. The app's answer (`fixed_mode`) has the last word.
const windowMode = isApp() ? startingWindowMode() : null;
if (windowMode !== null) useAppStore.getState().setAppMode(windowMode);
const requestedSession = captureSessionFromUrl();
if (requestedSession !== null) {
  // Review unless `mode=develop` (`serp worktree open`, §62): whatever mode the window was left in (§59).
  // `chat=` opens that chat of it (§98); a chat id with no such chat is `DevelopScreen`'s to fall back from, like the bell's.
  if (requestedSession.mode === 'develop') {
    if (requestedSession.chatId !== null) useAppStore.getState().openChatInDevelop(requestedSession.id, requestedSession.chatId);
    else useAppStore.getState().openSessionInDevelop(requestedSession.id);
  }
  // Review: opened below, once the session says which mode it belongs to (Issue #1168).
}

// `?pr=<GitHub PR URL>` (a Web Push notification for a PR with no session, docs/design.md §97): the phone's page only; the §93 PR sheet
// opens with the URL filled in, and the address is cleaned like `?session=`'s.
const requestedPrUrl = capturePrFromUrl(isRemoteMode());
if (requestedPrUrl !== null) useAppStore.getState().setRequestedPrUrl(requestedPrUrl);

// The app's origin changes with its port on every launch, so the app keeps the `serpiff-` keys of
// localStorage for the next launch (docs/design.md §64). `isApp()` needs the token captured above;
// a browser keeps its own localStorage and does nothing. `invoke` is resolved ahead so that the
// `pagehide` send can start the IPC without waiting for an import.
if (isApp()) {
  void preloadInvoke();
  // The two windows share one localStorage (§89); browser tabs do not follow each other.
  startStoreStorageSync();
  const stop = startAppLocalStorageSync({ storage: localStorage, send: saveLocalStorage, target: window });
  import.meta.hot?.dispose(stop);
  // The display preferences live in the app's DB, not in the backup above (docs/design.md §102).
  const stopPrefs = startAppPrefsSync({
    save: saveAppPrefs,
    load: loadAppPrefs,
    listen: (handler) => listenOwnEvent<string>(APP_PREFS_CHANGED_EVENT, (event) => handler(event.payload)),
  });
  import.meta.hot?.dispose(stopPrefs);
}

// The Review-only page (docs/design.md §107) answers the Orca plugin's question before it closes the tab; nothing in any other page.
installReviewHide();

// An iPad window's controls over the top left corner (docs/design.md §95): `data-window-controls` on <html> while it is one.
trackWindowControls();

// The PWA's offline page (docs/design.md §90): not in the app, which `isApp()` (the token captured above) tells.
registerServiceWorker();

// Window `focus` counts as focus too, not only `visibilitychange` (docs/design.md §7).
focusManager.setEventListener(windowFocusListener);

const queryClient = new QueryClient({
  // Offline behaviour included: docs/design.md §108.
  defaultOptions: APP_DEFAULT_OPTIONS,
});

// The app's windows (§89): this window's role, its mode reported to the app, what the other window hands over. Not in a browser.
startWindowRole(queryClient);
// The zoom-in keys the Windows menu cannot match (§109); nothing in a browser or on macOS.
startZoomKeys();

// What the server's machine can do (docs/design.md §109): read ahead, so the buttons that depend on it are not late. A failure (the agreement
// is not accepted yet, a restart) is read again when a footer that needs it mounts.
void queryClient.prefetchQuery(featuresQuery);

// Review, but a Develop branch session opens in Develop (docs/design.md §59, Issue #1168): decided by `GET /api/sessions/{id}`
// with `Opening…` in the header meanwhile (the window stays usable, §7「セッションを開く間の表示」); when the read fails or takes too long the caches decide, and with none it opens in Review.
if (requestedSession !== null && requestedSession.mode !== 'develop') void openRequestedSession(queryClient, requestedSession.id);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <UpdaterBridge />
      {/* Above every screen, the pairing and consent ones included: iOS 27 blurs the top edge of a home-screen app that has no fixed element there (docs/design.md §95) */}
      <StatusBarFill />
      {/* A phone with no device token sees the pairing screen instead of all of this (docs/design.md §91); nothing else changes */}
      <RemoteGate>
        {/* iOS in a browser tab only (docs/design.md §90): above the consent screen and the first-run guide (z-index 1050), below the consent steps' Dialog and the loading overlay, above an ordinary Dialog. Inside the remote gate: the pairing screen has its own home-screen guidance (§91) */}
        <PwaInstallBand />
        {/* Above the gate: `/api/language` answers before consent, and the gate keeps its query (docs/design.md §44) */}
        <LanguageBridge />
        <ConsentGate>
          <App />
          {/* After the agreement, over either mode: the chats a Quit interrupted (docs/design.md §67) */}
          <QuitResume />
        </ConsentGate>
      </RemoteGate>
      {/* Where dialogs and menus that leave their place in the page are drawn (`FeedbackButton`'s menu): before the dialogs below, which are in front of it (docs/design.md §48) */}
      <div id={MODAL_PORTAL_ROOT_ID} />
      {/* The app's own dialogs (updates, a menu action that failed): outside the gate too, and before ConfirmDialog, so a confirmation the user just asked for is in front of them (docs/design.md §48) */}
      <AppDialogBridge />
      {/* Outside the gate, so a confirmation can be asked on the consent screen too, and last: the front-most dialog is decided by DOM order (docs/design.md §48) */}
      <ConfirmDialog />
    </QueryClientProvider>
  </StrictMode>,
);
