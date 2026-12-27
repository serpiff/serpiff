import type { RefObject } from 'react';

import type { SessionEventsStatus } from '../../api/events';
import type { SessionInfo } from '../../api/types';
import type { Notice } from '../../lib/headerNotices';
import type { LspSetupNoticeLanguage } from '../../lib/lspSetupNotice';
import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import type { LspUpdateNoticeLanguage } from '../../lib/lspUpdateNotice';
import { DiffFooterLeft } from './DiffFooterLeft';
import { Footer } from './Footer';
import { useNoticesWiring } from './useNoticesWiring';
import { NoticesOverflowChip } from './NoticesOverflowChip';
import { useCan } from '../../lib/useCan';
import { DevelopBellChip } from './DevelopBellChip';
import { SuggestionsFinishedChip } from './SuggestionsFinishedChip';
import { KeepAwakeToggle } from '../Develop/KeepAwakeToggle';
import { TerminalToggle } from './TerminalToggle';

export interface DiffFooterProps {
  sessionId: number;
  info: SessionInfo;
  /** The head SHA being shown (a selected commit's, in Commits; else the session's `head_sha`). */
  sha: string;
  /** The paths of the diff being shown (Changes', or the selected commit's): which languages the
   * footer lists. */
  filePaths: readonly string[];
  /** `DiffView`'s own diff-pane scroll container: where focus goes when a chip's count reaches 0
   * while focus is inside it. */
  diffPaneRef: RefObject<HTMLElement | null>;
  notices: Notice[];
  missingLanguages: LspSetupNoticeLanguage[];
  untrustedLanguages: LspTrustNoticeLanguage[];
  /** The languages behind the `'lspUpdate'` rows (Issue #1033). */
  updateLanguages: LspUpdateNoticeLanguage[];
  onDismissLspLanguage: (id: string) => void;
  onCheckAgainLsp: () => Promise<boolean>;
  /** `lib/lspTrustNotice.ts`'s `lspTrustAuthor(lspStatusQuery.data)`. */
  lspTrustAuthorValue: string | null;
  connectionStatus: SessionEventsStatus;
  commentsErrorMessage: string | null;
  /** The session query's error while it still has data (Issue #191). */
  sessionErrorMessage: string | null;
  onRetrySession: () => Promise<unknown>;
  /** Opens the setup script's log dialog (docs/design.md §39): from `Running setup script…` and the
   * `⚠ N` list's `View log`. */
  onOpenSetupLog?: () => void;
  /** The `⚠ N` list's `New commits` row's `Refresh` (Issue #1417): `DiffView`'s manual Refresh. */
  onRefresh?: () => void;
  refreshPending?: boolean;
}

export type NoticesChipProps = Pick<
  DiffFooterProps,
  | 'sessionId'
  | 'info'
  | 'diffPaneRef'
  | 'notices'
  | 'missingLanguages'
  | 'untrustedLanguages'
  | 'updateLanguages'
  | 'onDismissLspLanguage'
  | 'onCheckAgainLsp'
  | 'lspTrustAuthorValue'
  | 'connectionStatus'
  | 'commentsErrorMessage'
  | 'sessionErrorMessage'
  | 'onRetrySession'
  | 'onOpenSetupLog'
  | 'onRefresh'
  | 'refreshPending'
>;

/**
 * The `⚠ N` chip (Issue #262, §7 "通知は常に ⚠ N にまとめる") with the one-shot LSP trust request it serves, in the footer. The narrow
 * screen has no footer: its "⋯" menu draws the same rows (`NoticeRows`, docs/design.md §92).
 */
export function DiffNoticesChip({
  sessionId,
  info,
  diffPaneRef,
  notices,
  missingLanguages,
  untrustedLanguages,
  updateLanguages,
  onDismissLspLanguage,
  onCheckAgainLsp,
  lspTrustAuthorValue,
  connectionStatus,
  commentsErrorMessage,
  sessionErrorMessage,
  onRetrySession,
  onOpenSetupLog,
  onRefresh,
  refreshPending,
}: NoticesChipProps) {
  const { onKeepOffLspTrust, trustOpenRequested, onTrustOpenHandled } = useNoticesWiring(sessionId, notices);
  return (
    <NoticesOverflowChip
      notices={notices}
      info={info}
      connectionStatus={connectionStatus}
      commentsErrorMessage={commentsErrorMessage}
      sessionErrorMessage={sessionErrorMessage}
      onRetrySession={onRetrySession}
      missingLanguages={missingLanguages}
      untrustedLanguages={untrustedLanguages}
      updateLanguages={updateLanguages}
      sessionId={sessionId}
      lspTrustAuthorValue={lspTrustAuthorValue}
      onDismissLspLanguage={onDismissLspLanguage}
      onCheckAgainLsp={onCheckAgainLsp}
      onKeepOffLspTrust={onKeepOffLspTrust}
      trustOpenRequested={trustOpenRequested}
      onTrustOpenHandled={onTrustOpenHandled}
      diffPaneRef={diffPaneRef}
      onOpenSetupLog={onOpenSetupLog}
      onRefresh={onRefresh}
      refreshPending={refreshPending}
    />
  );
}

/**
 * The footer of a session that has loaded (docs/design.md §38): on the left base…head and SHA, the sync
 * time, the language servers (`DiffFooterLeft`); on the right `☕` (keep awake, §86), the terminal toggle `>_`, `🔔 N`, `✦ N` and `⚠ N`.
 * The notices were the header bar's (Issue #262); the header no longer knows them.
 */
export function DiffFooter(props: DiffFooterProps) {
  const { sessionId, info, sha, filePaths, diffPaneRef, onOpenSetupLog } = props;
  // Not from outside (§94): the terminal.
  const canTerminal = useCan('terminal');
  // Not on the narrow screen or from outside (§94): the keep-awake button.
  const canKeepAwake = useCan('keepAwake');
  return (
    <Footer
      left={<DiffFooterLeft sessionId={sessionId} info={info} sha={sha} filePaths={filePaths} onOpenSetupLog={onOpenSetupLog} diffPaneRef={diffPaneRef} />}
      right={
        <>
          {/* Issue #1486 (§86): keep the Mac awake, left of the terminal toggle. */}
          {canKeepAwake && <KeepAwakeToggle />}
          {/* Issue #959 (§38): the terminal toggle, left of the notice chips (it was the header's). */}
          {canTerminal && <TerminalToggle />}
          {/* Issue #1331: Develop chats that finished or wait for a permission. */}
          <DevelopBellChip diffPaneRef={diffPaneRef} />
          {/* Issue #380: other sessions whose Suggestions run finished while they were not open. */}
          <SuggestionsFinishedChip diffPaneRef={diffPaneRef} />
          {/* Issue #262 (§7 "通知は常に ⚠ N にまとめる"): every notice shows as this ONE chip. */}
          <DiffNoticesChip {...props} />
        </>
      }
    />
  );
}
