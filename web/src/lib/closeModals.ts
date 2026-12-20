import { useAppStore } from '../store';

/** Closes what the page reload on a CLI open used to wipe: the modals kept in the store. Popups
 * that are component state in the header go with the header when the session changes. What
 * reappears by its own condition after a reload (Setup), the error dialogs
 * (`CliErrorsDialog`) and unsent drafts stay. `conversationDialogOpen` / `checkDialogRunId` /
 * `suggestionRunDialogOpen` are closed here too, since selecting the session already shown does
 * not go through `setSelectedSessionId` (which also resets them). The Develop screen's own state
 * (a default-branch row being opened, its dialogs) is dropped by the screen when
 * `developOpenNonce` moves (`openSessionInDevelop`, `requestDevelopFromPr`, §62, §37). The Merge dialog
 * is the exception while its own session's merge is running or still being tracked after a 504
 * (`mergeRunningFor`): the window is usable during a CLI open, so it may be mid-merge, and closing the
 * dialog would hide the result of a request already sent. The PR action confirmation (`prActionRequest`)
 * is closed too, unconditionally: a button press closes it at once and sends in the background, so
 * unlike Merge there is no running state to keep (Issue #1619). */
export function closeModals(): void {
  const s = useAppStore.getState();
  s.setHelpOpen(false);
  s.setSettingsOpen(false);
  s.setSetupOpen(false);
  s.setReviewOpen(false);
  if (s.mergeRunningFor !== s.mergeSessionId) s.setMergeSessionId(null);
  s.setPrActionRequest(null);
  s.setDevelopDeleteRequest(null);
  s.setReviewRequestsOpen(false);
  s.setConversationDialogOpen(false);
  s.setCheckDialogRunId(null);
  s.setSuggestionRunDialogOpen(false);
  s.setViewedPatternsDialog(null);
}
