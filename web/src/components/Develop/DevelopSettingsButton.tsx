import { useEffect, useRef } from 'react';

import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import diffStyles from '../DiffView/DiffView.module.css';
import { IconButton } from '../IconButton/IconButton';
import { SettingsIcon } from '../Icons/SettingsIcon';
import { SettingsPopover } from '../SettingsPopover/SettingsPopover';

/**
 * The gear at the right end of the Develop header, left of the "…" (docs/design.md §83): the same `IconButton` and
 * `SettingsPopover` as Review's `HeaderBar`, the popover in its Develop form (fewer rows). The open state is the store's
 * `settingsOpen`, shared with Review's, so `,` (`App.tsx`) reaches both; leaving the mode closes it (the unmount below,
 * as `HeaderBar` does), so it never waits open in the other mode. The gear stays in the bar at any width: the Develop
 * header has no overflow menu to move it into, and it is one button.
 */
export function DevelopSettingsButton({ className }: { className?: string }) {
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  useEffect(() => () => setSettingsOpen(false), [setSettingsOpen]);
  return (
    <div className={className === undefined ? diffStyles.settingsAnchor : `${diffStyles.settingsAnchor} ${className}`}>
      <IconButton
        ref={buttonRef}
        frame="outline"
        tone="neutral"
        className={diffStyles.headerIcon}
        onClick={() => setSettingsOpen(!settingsOpen)}
        title={t('common.withKey', { label: t('common.settings'), key: ',' })}
        label={t('common.settings')}
        aria-expanded={settingsOpen}
      >
        <SettingsIcon size={14} className={settingsOpen ? diffStyles.settingsGearSpinning : undefined} />
      </IconButton>
      {settingsOpen && <SettingsPopover develop anchorRef={buttonRef} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}
