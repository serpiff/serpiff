// The sidebar's Details panel body (Issue #1055, docs/design.md §54; the panel was Reviewers, §43): sections
// stacked in GitHub's order (Reviewers → Assignees → Labels → Projects → Milestone → Development → Notifications → Participants → Lock conversation, §56), each a heading (its English name and,
// at the right end, a `+` that opens its dialog) over its content, a line between them, one scroll for the
// whole panel. The Reviewers section is `ReviewersPanel` as it was; the others are `DetailsSections`.
// The panel's own heading (`✓N ✕N ●N`, `!`) stays in `SidebarPanels.tsx`, which is also the one observer that
// fetches and polls (`useReviewers`, `useDetails`); this reads the caches. The dialogs are mounted here, only
// while open, and are closed when the permission for their section goes.

import { useState } from 'react';
import type { ReactNode } from 'react';

import { useDetailsCache, useDetailsProjectsCanAdd, useReviewersCache } from '../../api/queries';
import { useCan } from '../../lib/useCan';
import { useT } from '../../i18n';
import { PanelShownContext } from '../../lib/detailsWrites';
import { IconButton } from '../IconButton/IconButton';
import { PlusIcon } from '../Icons/PlusIcon';
import { AddAssigneesDialog, AddLabelsDialog, AddToProjectsDialog, LockConversationDialog, SetMilestoneDialog } from './DetailsDialogs';
import {
  AssigneesSection,
  DevelopmentSection,
  LabelsSection,
  LockSection,
  MilestoneSection,
  NotificationsSection,
  ParticipantsSection,
  ProjectsSection,
} from './DetailsSections';
import { RequestReviewersDialog } from './RequestReviewersDialog';
import { PrActionsSection } from './PrActionsSection';
import { usePrActionRows } from './usePrActionRows';
import { ReviewersPanel } from './ReviewersPanel';
import styles from './DetailsPanel.module.css';

interface Props {
  sessionId: number;
  /** The sidebar keeps the panels it is not showing mounted (`display: none`); only the shown one counts as on screen for a failure's toast (§54). */
  shown: boolean;
}

type DialogId = 'reviewers' | 'assignees' | 'labels' | 'projects' | 'milestone' | 'lock';
type SectionId = DialogId | 'development' | 'notifications' | 'participants' | 'prActions';

/** The sections' names are English in every language (§54), like `Conversations`. The Lock line and the pull request actions have no heading:
 * its name is the section's `aria-label`. */
const SECTION_NAME: Record<SectionId, string> = {
  reviewers: 'Reviewers',
  assignees: 'Assignees',
  labels: 'Labels',
  projects: 'Projects',
  milestone: 'Milestone',
  development: 'Development',
  notifications: 'Notifications',
  participants: 'Participants',
  lock: 'Lock conversation',
  prActions: 'Pull request actions',
};

function Section({
  id,
  plus,
  count,
  children,
}: {
  id: SectionId;
  plus: { label: string; onClick: () => void } | null;
  /** Shown faintly after the name (Participants, §56). */
  count?: number;
  children: ReactNode;
}) {
  const headingId = `details-section-${id}`;
  if (id === 'lock' || id === 'prActions') {
    return (
      <section className={styles.section} aria-label={SECTION_NAME[id]} data-details-section={id}>
        {children}
      </section>
    );
  }
  return (
    <section className={styles.section} aria-labelledby={headingId} data-details-section={id}>
      <div className={styles.head}>
        <h3 id={headingId} className={styles.name}>
          {SECTION_NAME[id]}
          {count !== undefined && <span className={styles.count}> {count}</span>}
        </h3>
        {plus && (
          <IconButton size={20} focusRing="inside" onClick={plus.onClick} aria-haspopup="dialog" label={plus.label}>
            <PlusIcon size={10} />
          </IconButton>
        )}
      </div>
      {children}
    </section>
  );
}

export function DetailsPanel({ sessionId, shown }: Props) {
  const t = useT();
  const reviewers = useReviewersCache(sessionId);
  const details = useDetailsCache(sessionId);
  // From outside Details is read-only and has no Projects (§94): every write is treated as not permitted, and the Projects
  // section (whose read is not served either) is not drawn.
  const canWriteDetails = useCan('detailsEdit');
  const showProjects = useCan('detailsProjects');
  const canRequest = canWriteDetails && reviewers.data?.viewer_can_request === true;
  const canEdit = canWriteDetails && details.data?.viewer_can_edit === true;
  // Projects has its own request, permission and token scope: no `+` without the scope (§55).
  const canEditProjects = useDetailsProjectsCanAdd(sessionId) && showProjects;
  // The pull request actions above Lock conversation (§68); no section at all when there is none.
  const prActionRows = usePrActionRows(sessionId);
  const [open, setOpen] = useState<DialogId | null>(null);
  // A dialog belongs to its permission: no longer being able to request / edit closes it (derived during
  // render, no effect).
  // The lock dialog also goes when the conversation turns out to be locked already.
  const allowed =
    open === 'reviewers' ? canRequest : open === 'projects' ? canEditProjects : open === 'lock' ? canEdit && details.data?.lock.locked === false : canEdit;
  if (open !== null && !allowed) setOpen(null);
  const close = () => setOpen(null);

  const data =
    details.data !== undefined && !canWriteDetails
      ? { ...details.data, viewer_can_edit: false, subscription: { ...details.data.subscription, viewer_can_subscribe: false } }
      : details.data;
  return (
    <PanelShownContext.Provider value={shown}>
      <div className={styles.root}>
        <Section id="reviewers" plus={canRequest ? { label: t('sidebar.reviewers.dialogTitle'), onClick: () => setOpen('reviewers') } : null}>
          <ReviewersPanel sessionId={sessionId} />
        </Section>
        {!data ? (
          <div className={styles.status}>
            {details.isError ? (
              <div className={styles.error}>{t('sidebar.details.loadFailed', { message: details.error.message })}</div>
            ) : (
              t('sidebar.details.loading')
            )}
          </div>
        ) : (
          <>
            {details.isError && <div className={styles.lineError}>{t('sidebar.details.refreshFailed', { message: details.error.message })}</div>}
            <Section id="assignees" plus={canEdit ? { label: t('sidebar.details.addAssignees'), onClick: () => setOpen('assignees') } : null}>
              <AssigneesSection sessionId={sessionId} details={data} />
            </Section>
            <Section id="labels" plus={canEdit ? { label: t('sidebar.details.addLabels'), onClick: () => setOpen('labels') } : null}>
              <LabelsSection sessionId={sessionId} details={data} />
            </Section>
          </>
        )}
        {showProjects && (
          <Section id="projects" plus={canEditProjects ? { label: t('sidebar.details.addProjects'), onClick: () => setOpen('projects') } : null}>
            <ProjectsSection sessionId={sessionId} />
          </Section>
        )}
        {data && (
          <Section id="milestone" plus={canEdit ? { label: t('sidebar.details.setMilestone'), onClick: () => setOpen('milestone') } : null}>
            <MilestoneSection sessionId={sessionId} details={data} />
          </Section>
        )}
        {data && (
          <>
            <Section id="development" plus={null}>
              <DevelopmentSection details={data} />
            </Section>
            <Section id="notifications" plus={null}>
              <NotificationsSection sessionId={sessionId} details={data} />
            </Section>
            <Section id="participants" plus={null} count={data.participants.total_count}>
              <ParticipantsSection details={data} />
            </Section>
            {/* Above Lock conversation, as on GitHub (§68): the draft switch and Close / Reopen. Empty without a pull request or a permission. */}
            {prActionRows.length > 0 && (
              <Section id="prActions" plus={null}>
                <PrActionsSection sessionId={sessionId} rows={prActionRows} />
              </Section>
            )}
            {(canEdit || data.lock.locked) && (
              <Section id="lock" plus={null}>
                <LockSection sessionId={sessionId} details={data} onLock={() => setOpen('lock')} />
              </Section>
            )}
          </>
        )}
        {open === 'reviewers' && <RequestReviewersDialog sessionId={sessionId} onClose={close} />}
        {open === 'assignees' && <AddAssigneesDialog sessionId={sessionId} onClose={close} />}
        {open === 'labels' && <AddLabelsDialog sessionId={sessionId} onClose={close} />}
        {open === 'projects' && <AddToProjectsDialog sessionId={sessionId} onClose={close} />}
        {open === 'milestone' && <SetMilestoneDialog sessionId={sessionId} onClose={close} />}
        {open === 'lock' && <LockConversationDialog sessionId={sessionId} onClose={close} />}
      </div>
    </PanelShownContext.Provider>
  );
}
