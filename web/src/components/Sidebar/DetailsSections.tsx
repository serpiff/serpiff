// The Development, Notifications, Participants and Lock conversation sections are Issue #1057's (§56).
// The Assignees, Labels and Milestone sections of the Details panel (Issue #1055, docs/design.md §54):
// one row per value (`×` at the right end on hover and focus), the empty states, and `assign yourself`.
// Neither `+` (the section heading's, in `DetailsPanel`) nor `×` / `assign yourself` is drawn when the viewer
// cannot edit. A failed `×` / `assign yourself` is one line above the rows, and so is the failure of a write a
// dialog sent in the background (`lib/detailsWrites.ts`, §54 「送ったら閉じる」), with `Retry`; what is still on its
// way is laid over the rows, dimmed with a spinner. They read the cache that
// `SidebarPanels` fills (`useDetailsCache`).

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import {
  keys,
  useAddAssignees,
  useDetailsCache,
  useDetailsProjectsCache,
  useRemoveAssignees,
  useRemoveFromProjects,
  useRemoveLabels,
  useSetLock,
  useSetMilestone,
  useSetSubscription,
  waitDetailsWritesIdle,
  waitProjectsWritesIdle,
} from '../../api/queries';
import type { DetailsInfo, DetailsMilestone, DetailsProjectItem } from '../../api/types';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { useFocusAfterRemoval } from '../../lib/useFocusAfterRemoval';
import {
  detailsErrorText,
  developmentIssueColor,
  developmentIssueIcon,
  developmentIssueLabel,
  isAssigned,
  isNotificationsScopeError,
  isProjectScopeError,
  milestoneTitle,
  scopeTokenSource,
} from '../../lib/details';
import {
  serialSend,
  setSectionFailure,
  pendingAssignees,
  pendingLock,
  pendingLabels,
  pendingMilestone,
  pendingProjects,
  pendingStatus,
  useSectionWrites,
} from '../../lib/detailsWrites';
import type { SectionFailure, WriteSection } from '../../lib/detailsWrites';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { Avatar } from '../Avatar/Avatar';
import { Button } from '../Button/Button';
import { CloseButton } from '../IconButton/CloseButton';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { IssueStateIcon } from '../Icons/IssueStateIcon';
import { LockIcon } from '../Icons/LockIcon';
import { LabelDot } from './LabelDot';
import { ProjectDot } from './ProjectDot';
import { ScopeNotice } from './ScopeNotice';
import { SectionFailureLine, SendingStatus } from './SectionFailureLine';
import { SetProjectStatusDialog } from './DetailsDialogs';
import styles from './DetailsSections.module.css';

interface Props {
  sessionId: number;
  details: DetailsInfo;
}

/** The details from the section's own subscription to the cache, not from the panel's props: the panel's render may
 * still hold the list from before an answer when a change on its way leaves the store (`lib/detailsWrites.ts`), and the
 * row would blink out or show the old value between the two. The props are what is shown until the subscription has it. */
function useFreshDetails(sessionId: number, fallback: DetailsInfo): DetailsInfo {
  const details = useDetailsCache(sessionId).data ?? fallback;
  // From outside Details is read-only (§94): no write is permitted, whatever GitHub says of the viewer.
  const canWrite = useCan('detailsEdit');
  return canWrite || (!details.viewer_can_edit && !details.subscription.viewer_can_subscribe)
    ? details
    : { ...details, viewer_can_edit: false, subscription: { ...details.subscription, viewer_can_subscribe: false } };
}

/** The running rows (by key) and the last failure of one section, and the focus that a finished row must not
 * drop (`useFocusAfterRemoval`). */
function useSectionActions(
  data: unknown,
  rootRef: RefObject<HTMLDivElement | null>,
  read: () => unknown,
  idle: () => Promise<void>,
  /** The section's background failure line; a new action of the section clears it, like its own. */
  failureOf?: { session: number; section: WriteSection },
) {
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  // A failure of a section that keeps none in the store (`failureOf`: Notifications), worded when it is drawn (in the
  // language of that moment). The other sections' failures, a `×`'s included, are the store's one line (`fail`).
  const [error, setError] = useState<{ err: unknown } | null>(null);
  // A section with a background failure line (`failureOf`) keeps its failures in that one place, so a failed `×` and a
  // failed dialog send do not stand side by side (the newer replaces the older).
  const fail = (e: unknown) =>
    failureOf ? setSectionFailure(failureOf.session, failureOf.section, { kind: 'error', err: e, retry: null }) : setError({ err: e });
  const leftOut = (logins: string[]) => {
    if (failureOf) setSectionFailure(failureOf.session, failureOf.section, { kind: 'notAdded', logins });
  };
  const { arm, disarm, settle } = useFocusAfterRemoval(rootRef, data, running);

  async function run(key: string, action: () => Promise<unknown>) {
    if (running.has(key)) return;
    arm();
    if (failureOf) setSectionFailure(failureOf.session, failureOf.section, undefined);
    setError(null);
    setRunning((prev) => new Set(prev).add(key));
    try {
      await action();
      // While another write is running this answer did not touch the cache: wait for the last one's
      // refetch (the row stays disabled), then tell whether anything changed (§54「変更」, Issue #1061).
      await idle();
      settle(read());
    } catch (e) {
      disarm();
      fail(e);
      await idle();
    } finally {
      setRunning((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }
  return { running, error, setNotAdded: leftOut, run, focusRoot: () => rootRef.current?.focus() };
}

/** The running key of assign yourself; the rows' keys are `login:<login>`, so no login can collide with it. */
const SELF_KEY = 'action:self';

type Actions = ReturnType<typeof useSectionActions>;

/** The section's last failure above its rows: a failure of a write a dialog sent in the background (`failure`, with
 * `Retry`), and the local one of a `×` or another button of a section that keeps none in the store. A refused change
 * for a token without the section's scope is the scope line (`scope`: Projects' `project`, Notifications'
 * `notifications`), anything else one line of text. */
function Lines({
  actions,
  failure,
  section,
  scope = 'project',
  scopeShown = false,
}: {
  actions: Actions;
  failure?: SectionFailure;
  section?: WriteSection;
  scope?: 'project' | 'notifications';
  scopeShown?: boolean;
}) {
  const t = useT();
  const isScopeError = scope === 'notifications' ? isNotificationsScopeError : isProjectScopeError;
  return (
    <>
      {section && <SectionFailureLine failure={failure} section={section} onRetry={actions.focusRoot} scope={scope} scopeShown={scopeShown} />}
      {actions.error &&
        (isScopeError(actions.error.err) ? (
          // The section already shows the scope line (with its command) when a read found the scope missing.
          scopeShown ? null : <ScopeNotice scope={scope} mode="change" tokenSource={scopeTokenSource(actions.error.err)} />
        ) : (
          <div className={styles.lineError} role="alert">
            {detailsErrorText(actions.error.err, t)}
          </div>
        ))}
    </>
  );
}

/** One row. `sending`: the row is laid over the list while its write is on its way (dimmed, a spinner at the right end instead of `×`). */
function Row({
  busy,
  sending = false,
  title,
  children,
  remove,
}: {
  busy: boolean;
  sending?: boolean;
  title?: string;
  children: ReactNode;
  remove: ReactNode;
}) {
  const cls = [styles.row, busy ? styles.rowBusy : '', sending ? styles.rowSending : ''].filter(Boolean).join(' ');
  return (
    <li className={cls} title={title} aria-busy={sending || undefined}>
      {children}
      {sending ? (
        <span className={styles.sendingMark}>
          <RunSpinner />
        </span>
      ) : (
        <span className={styles.actions}>{remove}</span>
      )}
    </li>
  );
}

export function AssigneesSection({ sessionId, details: given }: Props) {
  const t = useT();
  const details = useFreshDetails(sessionId, given);
  const add = useAddAssignees(sessionId);
  const remove = useRemoveAssignees(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readDetails = () => qc.getQueryData(keys.details(sessionId));
  const actions = useSectionActions(details, rootRef, readDetails, () => waitDetailsWritesIdle(qc, sessionId), { session: sessionId, section: 'assignees' });
  const { pending, failure } = useSectionWrites(sessionId, 'assignees');
  const { assignees, viewer_can_edit: canEdit, viewer_login: viewer } = details;
  // On their way and not on the PR yet (a login once: the list has it when the answer or a re-read lands).
  const sendingPeople = pendingAssignees(pending).filter(
    (a, i, all) => !isAssigned(details, a.login) && all.findIndex((b) => b.login.toLowerCase() === a.login.toLowerCase()) === i,
  );
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <Lines actions={actions} failure={failure} section="assignees" />
      <SendingStatus sending={sendingPeople.length > 0} />
      {assignees.length === 0 && sendingPeople.length === 0 ? (
        <div className={styles.empty}>
          <span>{t('sidebar.details.noAssignees')}</span>
          {canEdit && viewer && (
            <>
              <span aria-hidden="true">—</span>
              <Button
                variant="link"
                tone="accent"
                size="sm"
                aria-disabled={actions.running.has(SELF_KEY)}
                onClick={() =>
                  void actions.run(SELF_KEY, async () => {
                    const result = await add.mutateAsync([viewer]);
                    if (result.not_added.length > 0) actions.setNotAdded(result.not_added);
                  })
                }
              >
                {t('sidebar.details.assignYourself')}
              </Button>
            </>
          )}
        </div>
      ) : (
        <ul className={styles.list}>
          {assignees.map((a) => {
            const key = `login:${a.login}`;
            const busy = actions.running.has(key);
            return (
              <Row
                key={a.login}
                busy={busy}
                title={a.name ?? undefined}
                remove={
                  canEdit && (
                    <CloseButton
                      size={20}
                      aria-disabled={busy}
                      onClick={() => void actions.run(key, async () => void (await remove.mutateAsync([a.login])))}
                      label={t('sidebar.details.removeAssignee', { login: a.login })}
                    />
                  )
                }
              >
                <Avatar author={{ login: a.login, avatar_url: a.avatar_url ?? '', bot: a.bot }} />
                <span className={styles.text}>{a.login}</span>
              </Row>
            );
          })}
          {sendingPeople.map((a) => (
            <Row key={`sending:${a.login}`} busy={false} sending title={a.name ?? undefined} remove={null}>
              <Avatar author={{ login: a.login, avatar_url: a.avatar_url ?? '', bot: a.bot }} />
              <span className={styles.text}>{a.login}</span>
            </Row>
          ))}
        </ul>
      )}
    </div>
  );
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function LabelsSection({ sessionId, details: given }: Props) {
  const t = useT();
  const details = useFreshDetails(sessionId, given);
  const remove = useRemoveLabels(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readDetails = () => qc.getQueryData(keys.details(sessionId));
  const actions = useSectionActions(details, rootRef, readDetails, () => waitDetailsWritesIdle(qc, sessionId), { session: sessionId, section: 'labels' });
  const { pending, failure } = useSectionWrites(sessionId, 'labels');
  const { labels, viewer_can_edit: canEdit } = details;
  const sendingLabels = pendingLabels(pending).filter(
    // GitHub's label names are case-insensitive, as in the dialog's candidates.
    (l, i, all) => !labels.some((x) => sameName(x.name, l.name)) && all.findIndex((m) => sameName(m.name, l.name)) === i,
  );
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <Lines actions={actions} failure={failure} section="labels" />
      <SendingStatus sending={sendingLabels.length > 0} />
      {labels.length === 0 && sendingLabels.length === 0 ? (
        <div className={styles.empty}>{t('sidebar.details.noLabels')}</div>
      ) : (
        <ul className={styles.list}>
          {labels.map((l) => {
            const busy = actions.running.has(l.name);
            return (
              <Row
                key={l.name}
                busy={busy}
                title={l.description ?? undefined}
                remove={
                  canEdit && (
                    <CloseButton
                      size={20}
                      aria-disabled={busy}
                      onClick={() => void actions.run(l.name, async () => void (await remove.mutateAsync([l.name])))}
                      label={t('sidebar.details.removeLabel', { name: l.name })}
                    />
                  )
                }
              >
                <LabelDot color={l.color} />
                <span className={styles.text}>{l.name}</span>
              </Row>
            );
          })}
          {sendingLabels.map((l) => (
            <Row key={`sending:${l.name}`} busy={false} sending title={l.description ?? undefined} remove={null}>
              <LabelDot color={l.color} />
              <span className={styles.text}>{l.name}</span>
            </Row>
          ))}
        </ul>
      )}
    </div>
  );
}

interface ProjectsProps {
  sessionId: number;
}

/** The Projects section (Issue #1056, docs/design.md §55): a request of its own, so its loading, failure and
 * missing token scope are drawn here and touch no other section. */
export function ProjectsSection({ sessionId }: ProjectsProps) {
  const t = useT();
  // Read here, not in `DetailsPanel`: the poll then re-renders this section alone. `error` is the last
  // read's failure (the first one when there is no `data`, a refresh's otherwise).
  const query = useDetailsProjectsCache(sessionId);
  const data = query.data;
  const error = query.isError ? query.error : null;
  const remove = useRemoveFromProjects(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readProjects = () => qc.getQueryData(keys.detailsProjects(sessionId));
  const actions = useSectionActions(data, rootRef, readProjects, () => waitProjectsWritesIdle(qc, sessionId), { session: sessionId, section: 'projects' });
  const { pending, failure } = useSectionWrites(sessionId, 'projects');
  const [statusFor, setStatusFor] = useState<string | null>(null);
  // Laid over what was read: the Status being sent replaces the row's (the last one chosen; `null` is a clear),
  // and the projects being joined get a row of their own until the list has them.
  const statusSending = (itemId: string) => pendingStatus(pending, itemId) !== undefined;
  const shownItems = (data?.items ?? []).map((item) => {
    const sent = pendingStatus(pending, item.item_id);
    return sent ? { ...item, status: sent.value } : item;
  });
  const sendingProjects = pendingProjects(pending).filter(
    (c, i, all) => !data?.items.some((x) => x.project.id === c.id) && all.findIndex((d) => d.id === c.id) === i,
  );

  let body: ReactNode;
  if (!data) {
    body = (
      <div className={error ? styles.lineError : styles.empty}>
        {error ? t('sidebar.details.projectsLoadFailed', { message: error.message }) : t('sidebar.details.projectsLoading')}
      </div>
    );
  } else if (data.scope_missing) {
    body = <ScopeNotice mode="show" hiddenCount={data.hidden_count} tokenSource={data.token_source} />;
  } else if (data.items.length === 0 && sendingProjects.length === 0) {
    body = <div className={styles.empty}>{t('sidebar.details.noProjects')}</div>;
  } else {
    body = (
      <ul className={styles.list}>
        {shownItems.map((item) => (
          <ProjectRow
            key={item.item_id}
            item={item}
            canEdit={data.viewer_can_edit && item.project.viewer_can_update}
            busy={actions.running.has(item.item_id)}
            sending={statusSending(item.item_id)}
            onSetStatus={() => setStatusFor(item.item_id)}
            onRemove={() =>
              void actions.run(item.item_id, async () => void (await remove.mutateAsync([{ project_id: item.project.id, item_id: item.item_id }])))
            }
          />
        ))}
        {sendingProjects.map((c) => (
          <Row key={`sending:${c.id}`} busy={false} sending title={`${c.owner_login}/${c.number}`} remove={null}>
            <div className={styles.projectBody}>
              <span className={styles.text}>
                {c.title}
                {c.closed && <span className={styles.closed}> {t('sidebar.details.closed')}</span>}
              </span>
            </div>
          </Row>
        ))}
      </ul>
    );
  }
  const statusItem = shownItems.find((i) => i.item_id === statusFor);
  // The status dialog belongs to its row's right to change it: gone with the item, the right or the Status
  // field, it closes, and it does not open again when the item comes back (derived during render).
  const statusOpen = data && statusItem && statusItem.status_field && data.viewer_can_edit && statusItem.project.viewer_can_update ? statusItem : null;
  if (statusFor !== null && !statusOpen) setStatusFor(null);
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      {data && error && <div className={styles.lineError}>{t('sidebar.details.projectsRefreshFailed', { message: error.message })}</div>}
      <Lines actions={actions} failure={failure} section="projects" scopeShown={data?.scope_missing === true} />
      <SendingStatus sending={sendingProjects.length > 0 || shownItems.some((i) => statusSending(i.item_id))} />
      {body}
      {statusOpen && <SetProjectStatusDialog sessionId={sessionId} item={statusOpen} onClose={() => setStatusFor(null)} />}
    </div>
  );
}

function ProjectRow({
  item,
  canEdit,
  busy,
  sending,
  onSetStatus,
  onRemove,
}: {
  item: DetailsProjectItem;
  canEdit: boolean;
  busy: boolean;
  /** Its Status is on its way (`item.status` is already the new one). */
  sending: boolean;
  onSetStatus: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const { project, status, status_field: field } = item;
  // The sentence comes whole from the dictionary (`Status: {value}`); the dot sits in front of the value.
  const [before, after = ''] = t('sidebar.details.status', { value: '\u0000' }).split('\u0000');
  const nameText = status ? status.name : t('sidebar.details.statusNone');
  // One flex line (Issue #1223): `Status:` and the dot keep their size, only the name shrinks and gets the ellipsis.
  const value = (
    <span className={styles.statusLine}>
      <span className={styles.statusFixed}>{before}</span>
      <span className={styles.statusValue}>
        {status && <ProjectDot className={styles.statusDot} color={status.color} />}
        <span className={styles.statusName}>{nameText}</span>
      </span>
      {after && <span className={styles.statusFixed}>{after}</span>}
    </span>
  );
  return (
    <Row
      busy={busy}
      sending={sending}
      title={`${project.owner_login}/${project.number}`}
      remove={
        canEdit && (
          <CloseButton
            size={20}
            aria-disabled={busy}
            onClick={onRemove}
            label={t('sidebar.details.removeProject', { title: project.title })}
          />
        )
      }
    >
      <div className={styles.projectBody}>
        <span className={styles.text}>
          {project.title}
          {project.closed && <span className={styles.closed}> {t('sidebar.details.closed')}</span>}
        </span>
        {field &&
          (canEdit ? (
            <Button
              variant="link"
              tone="muted"
              size="xs"
              focusRing="inside"
              className={styles.statusButton}
              aria-haspopup="dialog"
              aria-label={t('sidebar.details.setStatusIn', { project: project.title })}
              title={t('sidebar.details.setStatusIn', { project: project.title })}
              aria-disabled={busy}
              onClick={onSetStatus}
            >
              {value}
            </Button>
          ) : (
            <span className={styles.status} title={nameText}>
              {value}
            </span>
          ))}
      </div>
    </Row>
  );
}

export function MilestoneSection({ sessionId, details: given }: Props) {
  const t = useT();
  const details = useFreshDetails(sessionId, given);
  const set = useSetMilestone(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readDetails = () => qc.getQueryData(keys.details(sessionId));
  const actions = useSectionActions(details, rootRef, readDetails, () => waitDetailsWritesIdle(qc, sessionId), { session: sessionId, section: 'milestone' });
  const { pending, failure } = useSectionWrites(sessionId, 'milestone');
  const { viewer_can_edit: canEdit } = details;
  // The last one chosen while it is still on its way is the one shown, whatever the list says.
  const sent = pendingMilestone(pending);
  const sending = sent !== undefined;
  const milestone: DetailsMilestone | null = sent ?? details.milestone;
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <Lines actions={actions} failure={failure} section="milestone" />
      <SendingStatus sending={sending} />
      {!milestone ? (
        <div className={styles.empty}>{t('sidebar.details.noMilestone')}</div>
      ) : (
        <ul className={styles.list}>
          <Row
            busy={actions.running.has('milestone')}
            sending={sending}
            title={milestoneTitle(milestone, t)}
            remove={
              canEdit && (
                <CloseButton
                  size={20}
                  aria-disabled={actions.running.has('milestone')}
                  // In the same order as the dialog's choices (`serialKey: 'milestone'`), so the answers cannot swap the result.
                  onClick={() =>
                    void actions.run('milestone', () => serialSend(sessionId, 'milestone', async () => void (await set.mutateAsync(null))))
                  }
                  label={t('sidebar.details.removeMilestone', { title: milestone.title })}
                />
              )
            }
          >
            <span className={styles.text}>
              {milestone.title}
              {milestone.state === 'closed' && <span className={styles.closed}> {t('sidebar.details.closed')}</span>}
            </span>
          </Row>
        </ul>
      )}
    </div>
  );
}

/** The Development section (§56): the Issues this PR closes when merged. Display only. */
export function DevelopmentSection({ details }: { details: DetailsInfo }) {
  const t = useT();
  const { issues, total_count: total, repo } = details.development;
  // Nothing to show and nothing hidden: `None yet`. Rows that could not be read (total > 0) still say how many.
  if (issues.length === 0 && total === 0) return <div className={styles.empty}>{t('sidebar.details.noIssues')}</div>;
  const more = total - issues.length;
  return (
    <div className={styles.content}>
      <ul className={styles.list}>
        {issues.map((issue) => (
          <li key={`${issue.repo}#${issue.number}`} className={styles.row} title={issue.title}>
            <a className={styles.issueLink} href={issue.url} {...externalLinkClickHandlers(issue.url)}>
              <span className={styles.issueIcon} style={{ color: developmentIssueColor(issue) }}>
                <IssueStateIcon kind={developmentIssueIcon(issue)} />
              </span>
              <span className={styles.text}>{developmentIssueLabel(issue, repo)}</span>
            </a>
          </li>
        ))}
      </ul>
      {more > 0 && <div className={styles.more}>{t('sidebar.details.moreIssues', { n: more })}</div>}
    </div>
  );
}

/** The Notifications section (§56): the subscription's one sentence and its button. The button is one element
 * whose label changes (Subscribe / Unsubscribe), so the focus stays on it. A refused change for a token
 * without the notifications scope is the scope line in the section. */
export function NotificationsSection({ sessionId, details }: Props) {
  const t = useT();
  const set = useSetSubscription(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readDetails = () => qc.getQueryData(keys.details(sessionId));
  const actions = useSectionActions(details, rootRef, readDetails, () => waitDetailsWritesIdle(qc, sessionId));
  const { state, viewer_can_subscribe: canSubscribe } = details.subscription;
  const subscribed = state === 'subscribed';
  const text = t(subscribed ? 'sidebar.details.subscribedText' : state === 'ignored' ? 'sidebar.details.ignoredText' : 'sidebar.details.unsubscribedText');
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <Lines actions={actions} scope="notifications" />
      <div className={styles.notify}>
        <span>{text}</span>
        {canSubscribe && (
          <Button
            size="sm"
            aria-disabled={actions.running.has('subscription')}
            onClick={() => void actions.run('subscription', async () => void (await set.mutateAsync(subscribed ? 'unsubscribed' : 'subscribed')))}
          >
            {t(subscribed ? 'sidebar.details.unsubscribe' : 'sidebar.details.subscribe')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The Participants section (§56): avatars only, `+N` for the people past the first 100. */
export function ParticipantsSection({ details }: { details: DetailsInfo }) {
  const t = useT();
  const { users, total_count: total } = details.participants;
  // Nobody to show and nobody hidden: `None yet`; avatars that could not be read still count in `+N`.
  if (users.length === 0 && total === 0) return <div className={styles.empty}>{t('sidebar.details.noParticipants')}</div>;
  const more = total - users.length;
  return (
    <div className={`${styles.content} ${styles.avatars}`}>
      {users.map((u) => (
        <span key={u.login} className={styles.avatar} title={u.name ? `${u.login} (${u.name})` : u.login}>
          <Avatar author={{ login: u.login, avatar_url: u.avatar_url ?? '', bot: false }} />
        </span>
      ))}
      {more > 0 && <span className={styles.moreAvatars}>{t('sidebar.details.moreParticipants', { n: more })}</span>}
    </div>
  );
}

/** The Lock conversation line (§56): a padlock and one button, `Lock conversation` (opens the dialog, `onLock`)
 * or, while locked, `Locked as <reason>` and `Unlock conversation` (at once). One button element for both, so the
 * focus stays on it. Without `viewer_can_edit` only the state is drawn (`DetailsPanel` leaves the section out when
 * there is nothing locked). */
export function LockSection({ sessionId, details: given, onLock }: Props & { onLock: () => void }) {
  const t = useT();
  const details = useFreshDetails(sessionId, given);
  const set = useSetLock(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const readDetails = () => qc.getQueryData(keys.details(sessionId));
  const actions = useSectionActions(details, rootRef, readDetails, () => waitDetailsWritesIdle(qc, sessionId), { session: sessionId, section: 'lock' });
  const { pending, failure } = useSectionWrites(sessionId, 'lock');
  // The lock the dialog sent is still going out (§54 「送ったら閉じる」): the line says so, with a spinner, and the button waits.
  const locking = pendingLock(pending);
  const { locked, reason } = details.lock;
  const state = locking ? t('sidebar.details.locking') : !locked ? null : reason ? t('sidebar.details.lockedAs', { reason: t(`sidebar.details.lockReason.${reason}`) }) : t('sidebar.details.locked');
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <Lines actions={actions} failure={failure} section="lock" />
      <SendingStatus sending={locking} text={t('sidebar.details.locking')} />
      <div className={styles.lockLine}>
        <LockIcon size={14} />
        {state !== null && <span aria-hidden={locking || undefined}>{state}</span>}
        {locking && <RunSpinner />}
        {details.viewer_can_edit && (
          <Button
            variant="link"
            tone="accent"
            size="sm"
            aria-haspopup={locked ? undefined : 'dialog'}
            aria-disabled={actions.running.has('lock') || locking}
            onClick={() => (locking ? undefined : locked ? void actions.run('lock', async () => void (await set.mutateAsync({ locked: false, reason: null }))) : onLock())}
          >
            {t(locked ? 'sidebar.details.unlockConversation' : 'sidebar.details.lockConversation')}
          </Button>
        )}
      </div>
    </div>
  );
}
