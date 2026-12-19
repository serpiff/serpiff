// (Issue #1057, docs/design.md §56: `LockConversationDialog`, a `Dialog` of its own.)
// The three dialogs behind the Details panel's `+` (Issue #1055, docs/design.md §54 「ダイアログ」): Add
// assignees, Add labels and Set milestone, each a thin wrapper over `DetailsPickDialog` that says what a
// candidate looks like and what sending does. Mounted by `DetailsPanel` only while open. Sending closes the
// dialog and goes on in the background (`submitInBackground`, §54 「送ったら閉じる」, Issue #1247): what is on its
// way is left out of the candidates, so it cannot be picked twice.

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
  useAddAssignees,
  useAddLabels,
  useAddToProjects,
  useDetailsCache,
  useDetailsProjectsCache,
  useSetLock,
  useSetMilestone,
  useSetProjectStatus,
  waitDetailsWritesIdle,
  waitProjectsWritesIdle,
} from '../../api/queries';
import type { DetailsAssignee, DetailsLabel, DetailsMilestone, DetailsProjectCandidate, DetailsProjectItem, LockReason } from '../../api/types';
import { useT } from '../../i18n';
import { dueDate, isAssigned, LOCK_REASONS, nextLabelColor } from '../../lib/details';
import { pendingAssignees, pendingLabels, pendingMilestone, pendingProjects, submitInBackground, usePending } from '../../lib/detailsWrites';
import { Avatar } from '../Avatar/Avatar';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import { DetailsPickDialog } from './DetailsPickDialog';
import { LabelDot } from './LabelDot';
import { ProjectDot } from './ProjectDot';
import lockStyles from './DetailsDialogs.module.css';
import styles from './RequestReviewersDialog.module.css';

interface Props {
  sessionId: number;
  onClose: () => void;
}

export function AddAssigneesDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const details = useDetailsCache(sessionId);
  const add = useAddAssignees(sessionId);
  const qc = useQueryClient();
  const pending = usePending(sessionId);
  const sending = (login: string) => pendingAssignees(pending).some((a) => a.login.toLowerCase() === login.toLowerCase());
  return (
    <DetailsPickDialog<DetailsAssignee>
      title={t('sidebar.details.addAssignees')}
      kind="assignees"
      sessionId={sessionId}
      multi
      searchLabel={t('sidebar.details.searchPeople')}
      emptyText={t('sidebar.details.noPeople')}
      submitLabel={t('sidebar.details.assign')}
      keyOf={(c) => c.login.toLowerCase()}
      nameOf={(c) => (c.name ? `${c.login}${t('common.listSeparator')}${c.name}` : c.login)}
      renderOption={(c) => (
        <>
          <Avatar author={{ login: c.login, avatar_url: c.avatar_url ?? '', bot: c.bot }} />
          <span className={styles.optionText}>
            <span className={styles.login}>{c.login}</span>
            {c.name && <span className={styles.name}>{c.name}</span>}
          </span>
        </>
      )}
      exclude={(c) => isAssigned(details.data, c.login) || sending(c.login)}
      onSubmit={(chosen) =>
        submitInBackground({
          session: sessionId,
          section: 'assignees',
          change: { kind: 'assignees', add: chosen },
          send: async () => {
            const result = await add.mutateAsync(chosen.map((c) => c.login));
            return { notAdded: result.not_added };
          },
          idle: () => waitDetailsWritesIdle(qc, sessionId),
        })
      }
      onClose={onClose}
    />
  );
}

/** An Add labels candidate: a label of the repository, or (`isNew`) one to create when the picks are sent (`Apply`, Enter, or any close)
 * (§54 「ラベルを作る」). The `Create label` row and the `New` row it becomes once picked are the same candidate. */
interface LabelChoice extends DetailsLabel {
  isNew?: true;
}

export function AddLabelsDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const details = useDetailsCache(sessionId);
  const add = useAddLabels(sessionId);
  const qc = useQueryClient();
  const pending = usePending(sessionId);
  // Chosen when the dialog opens, drawn again whenever a new label joins the picks.
  const [color, setColor] = useState(() => nextLabelColor());
  const canCreate = details.data?.viewer_can_create_labels === true;
  // On the PR, or on its way (the labels created with the same `Apply` are on their way too).
  const has = (name: string) =>
    (details.data?.labels.some((l) => l.name.toLowerCase() === name.toLowerCase()) ?? false) ||
    pendingLabels(pending).some((l) => l.name.toLowerCase() === name.toLowerCase());
  return (
    <DetailsPickDialog<LabelChoice>
      title={t('sidebar.details.addLabels')}
      kind="labels"
      sessionId={sessionId}
      multi
      searchLabel={t('sidebar.details.searchLabels')}
      emptyText={t('sidebar.details.noMatchingLabels')}
      submitLabel={t('sidebar.details.apply')}
      keyOf={(c) => (c.isNew ? `new:${c.name.toLowerCase()}` : `l:${c.name}`)}
      nameOf={(c, checked) =>
        c.isNew
          ? checked
            ? `${c.name}${t('common.listSeparator')}${t('sidebar.details.newLabel')}`
            : t('sidebar.details.createLabel', { name: c.name })
          : c.description
            ? `${c.name}${t('common.listSeparator')}${c.description}`
            : c.name
      }
      renderOption={(c, checked) => (
        <>
          <LabelDot color={c.color} />
          <span className={styles.optionText}>
            <span className={styles.login}>{c.isNew && !checked ? t('sidebar.details.createLabel', { name: c.name }) : c.name}</span>
            {c.description && <span className={styles.name}>{c.description}</span>}
          </span>
          {c.isNew && checked && <span className={styles.reason}>{t('sidebar.details.newLabel')}</span>}
        </>
      )}
      exclude={(c) => has(c.name)}
      pinned={(c) => c.isNew === true}
      // Exact: GitHub looks a label up by its exact name, so `Fresh` is not what `fresh` stands for and stays visible.
      hides={(c, p) => c.name === p.name}
      markOf={(c, checked) => (checked ? '✓' : c.isNew ? '+' : '')}
      trailing={({ query, settled, fetched, picked }) => {
        const lower = query.toLowerCase();
        const same = (name: string) => name.toLowerCase() === lower;
        if (!canCreate || query === '' || !settled) return null;
        if (fetched.some((c) => same(c.name)) || has(query) || [...picked.values()].some((c) => same(c.name))) return null;
        return { name: query, color, description: null, isNew: true };
      }}
      onToggle={(c, added) => {
        if (c.isNew && added) setColor((prev) => nextLabelColor(prev));
      }}
      onSubmit={(chosen) =>
        submitInBackground({
          session: sessionId,
          section: 'labels',
          change: { kind: 'labels', add: chosen.map(({ name, color, description }) => ({ name, color, description })) },
          send: async () => {
            await add.mutateAsync({
              names: chosen.filter((c) => !c.isNew).map((c) => c.name),
              create: chosen.filter((c) => c.isNew).map((c) => ({ name: c.name, color: c.color })),
            });
          },
          idle: () => waitDetailsWritesIdle(qc, sessionId),
        })
      }
      onClose={onClose}
    />
  );
}

export function SetMilestoneDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const details = useDetailsCache(sessionId);
  const set = useSetMilestone(sessionId);
  const qc = useQueryClient();
  const pending = usePending(sessionId);
  // What the section shows: the last one chosen that is still on its way, else the milestone on the PR.
  const current = (pendingMilestone(pending) ?? details.data?.milestone)?.number;
  return (
    <DetailsPickDialog<DetailsMilestone>
      title={t('sidebar.details.setMilestone')}
      kind="milestones"
      sessionId={sessionId}
      multi={false}
      searchLabel={t('sidebar.details.searchMilestones')}
      emptyText={t('sidebar.details.noMatchingMilestones')}
      keyOf={(c) => String(c.number)}
      nameOf={(c) => (c.state === 'closed' ? `${c.title}${t('common.listSeparator')}${t('sidebar.details.closed')}` : c.title)}
      renderOption={(c) => (
        <>
          <span className={styles.optionText}>
            <span className={styles.login}>{c.title}</span>
            {dueDate(c) && <span className={styles.name}>{dueDate(c)}</span>}
          </span>
          {c.state === 'closed' && <span className={styles.reason}>{t('sidebar.details.closed')}</span>}
        </>
      )}
      exclude={(c) => current === c.number}
      onSubmit={([chosen]) =>
        submitInBackground({
          session: sessionId,
          section: 'milestone',
          change: { kind: 'milestone', value: chosen },
          send: async () => void (await set.mutateAsync(chosen.number)),
          idle: () => waitDetailsWritesIdle(qc, sessionId),
          serialKey: 'milestone',
        })
      }
      onClose={onClose}
    />
  );
}

export function AddToProjectsDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const projects = useDetailsProjectsCache(sessionId);
  const add = useAddToProjects(sessionId);
  const qc = useQueryClient();
  const pending = usePending(sessionId);
  // Candidates the PR has joined since the list was read, or is joining (an earlier add of this dialog), are left out again.
  const isIn = (id: string) =>
    (projects.data?.items.some((i) => i.project.id === id) ?? false) ||
    pendingProjects(pending).some((c) => c.id === id);
  return (
    <DetailsPickDialog<DetailsProjectCandidate>
      title={t('sidebar.details.addProjects')}
      kind="projects"
      sessionId={sessionId}
      multi
      searchLabel={t('sidebar.details.searchProjects')}
      emptyText={t('sidebar.details.noMatchingProjects')}
      submitLabel={t('sidebar.details.addToProjects')}
      keyOf={(c) => c.id}
      nameOf={(c) => `${c.title}${t('common.listSeparator')}${c.owner_login}/${c.number}`}
      renderOption={(c) => (
        <span className={styles.optionText}>
          <span className={styles.login}>{c.title}</span>
          <span className={styles.name}>{`${c.owner_login}/${c.number}`}</span>
        </span>
      )}
      exclude={(c) => isIn(c.id)}
      onSubmit={(chosen) =>
        submitInBackground({
          session: sessionId,
          section: 'projects',
          change: { kind: 'projects', add: chosen },
          send: async () => void (await add.mutateAsync(chosen.map((c) => c.id))),
          idle: () => waitProjectsWritesIdle(qc, sessionId),
        })
      }
      onClose={onClose}
    />
  );
}

/** A choice of the Set status dialog: an option of the project's Status field, or `Clear status` (`id` null). */
interface StatusChoice {
  id: string | null;
  name: string;
  color: string | null;
}

export function SetProjectStatusDialog({ sessionId, item, onClose }: Props & { item: DetailsProjectItem }) {
  const t = useT();
  const set = useSetProjectStatus(sessionId);
  const qc = useQueryClient();
  // `item` is the row as shown (`ProjectsSection` lays the status being sent over it), so the current value is the last one chosen.
  const field = item.status_field;
  // GitHub's order; the current value is left out, and a set value can be cleared (first).
  const choices: StatusChoice[] = [
    ...(item.status ? [{ id: null, name: t('sidebar.details.clearStatus'), color: null }] : []),
    ...(field?.options ?? []).filter((o) => o.id !== item.status?.option_id),
  ];
  return (
    <DetailsPickDialog<StatusChoice>
      title={t('sidebar.details.setStatusIn', { project: item.project.title })}
      kind="projects"
      sessionId={sessionId}
      multi={false}
      searchLabel={t('sidebar.details.searchStatuses')}
      emptyText={t('sidebar.details.noMatchingStatuses')}
      localItems={choices}
      keyOf={(c) => c.id ?? 'clear'}
      nameOf={(c) => c.name}
      renderOption={(c) => (
        <>
          {c.color && <ProjectDot color={c.color} />}
          <span className={styles.optionText}>
            <span className={styles.login}>{c.name}</span>
          </span>
        </>
      )}
      onSubmit={([chosen]) => {
        if (!field) return;
        const option = field.options.find((o) => o.id === chosen.id);
        submitInBackground({
          session: sessionId,
          section: 'projects',
          change: { kind: 'status', itemId: item.item_id, value: option ? { option_id: option.id, name: option.name, color: option.color } : null },
          send: async () => void (await set.mutateAsync({ project_id: item.project.id, item_id: item.item_id, field_id: field.id, option_id: chosen.id })),
          idle: () => waitProjectsWritesIdle(qc, sessionId),
          serialKey: `status:${item.item_id}`,
        });
      }}
      onClose={onClose}
    />
  );
}

/** The Lock conversation dialog (§56): the optional reason, then `Lock conversation`. Locking has outside effects (other
 * users can no longer comment), so it asks. Pressing `Lock conversation` closes the dialog and the lock goes on in the
 * background (§54 「送ったら閉じる」, Issue #1247): the Lock section shows `Locking…`, and a failure is its line, with `Retry`. */
export function LockConversationDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const lock = useSetLock(sessionId);
  const qc = useQueryClient();
  const [reason, setReason] = useState<LockReason | 'none'>('none');
  function submit() {
    const chosen = reason === 'none' ? null : reason;
    submitInBackground({
      session: sessionId,
      section: 'lock',
      change: { kind: 'lock', reason: chosen },
      send: async () => void (await lock.mutateAsync({ locked: true, reason: chosen })),
      idle: () => waitDetailsWritesIdle(qc, sessionId),
    });
    onClose();
  }
  const options = [
    { value: 'none' as const, label: t('sidebar.details.lockReasonNone') },
    ...LOCK_REASONS.map((r) => ({ value: r, label: t(`sidebar.details.lockReasonOption.${r}`) })),
  ];
  return (
    <Dialog title={t('sidebar.details.lockDialogTitle')} size="sm" isolateKeys onClose={onClose}>
      <div className={styles.body}>
        <p className={lockStyles.text}>{t('sidebar.details.lockDialogBody')}</p>
        <SegmentedControl<LockReason | 'none'>
          options={options}
          value={reason}
          onChange={setReason}
          className={lockStyles.reasons}
          aria-label={t('sidebar.details.lockReasonLabel')}
        />
        <ButtonRow className={lockStyles.footer}>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={submit}>
            {t('sidebar.details.lockConversation')}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
