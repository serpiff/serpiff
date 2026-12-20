import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef } from 'react';
import { fn } from 'storybook/test';

import { keys } from '../../api/queries';
import { ApiError } from '../../api/client';
import { SETTINGS } from '../../../.storybook/fixtures';
import { SettingsIcon } from '../Icons/SettingsIcon';
import { SettingsPopover } from './SettingsPopover';

// The panel is a `Popover` (`position: fixed`, right-aligned to the gear button
// and kept inside the window, docs/design.md §49), so the story puts the button
// at the right end of a row and leaves room below for it to hang into.
function Anchored({ onClose, withRepositorySettings = true, withRemoteAccess = true, develop = false }: { onClose: () => void; withRepositorySettings?: boolean; withRemoteAccess?: boolean; develop?: boolean }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <div style={{ width: 360, height: 480, margin: 16, display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', color: 'var(--text)' }}>
      <div style={{ display: 'flex' }}>
        <button
          type="button"
          ref={anchorRef}
          aria-label="Settings"
          style={{ padding: 6, color: 'inherit', background: 'var(--panel-bg)', border: '1px solid var(--border)', borderRadius: 6 }}
        >
          <SettingsIcon size={14} />
        </button>
        <SettingsPopover anchorRef={anchorRef} develop={develop} onClose={onClose} onOpenRepositorySettings={withRepositorySettings ? () => {} : undefined} onOpenRemoteAccess={withRemoteAccess ? () => {} : undefined} />
      </div>
    </div>
  );
}

const meta = {
  title: 'Components/SettingsPopover',
  component: Anchored,
  args: { onClose: fn() },
  argTypes: { onClose: { control: false } },
  parameters: { queryData: [[keys.settings(), SETTINGS]] },
} satisfies Meta<typeof Anchored>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The theme segment follows the toolbar's theme; the checkboxes show the server's settings. The last rows, under a rule, are `Repository settings…` (Free or Paid; opens the session's repository settings) and `スマホからの接続…` / `Connect from phone…` (docs/design.md §91; opens its dialog). */
export const Loaded: Story = {};
export const AllOff: Story = {
  parameters: { queryData: [[keys.settings(), { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: false, ui_language: 'en', language: 'en' }]] },
};
/** The server's language is `ja`: the Language row reads 言語 / 自動. */
export const Japanese: Story = {
  parameters: {
    queryData: [
      [keys.settings(), { ...SETTINGS, ui_language: 'ja', language: 'ja' }],
      [keys.language(), { language: 'ja' }],
    ],
  },
};
/** Before the first read lands the checkboxes are disabled. */
export const Loading: Story = { parameters: { queryData: [] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.settings(), new ApiError(500, 'internal error')]] },
};
/** No session, or its repository is not known: the last row is not drawn. */
export const NoRepository: Story = { args: { withRepositorySettings: false } };
/** The phone's own page (remote mode): no `Connect from phone…`, the Mac's management API is not served to it (docs/design.md §91). */
export const RemotePage: Story = { args: { withRemoteAccess: false } };
/** The Develop mode's form (docs/design.md §83): only the rows that work there; no generated-file / AI heading / language server rows, no repository settings. */
export const Develop: Story = { args: { develop: true } };
/** The Develop form when the settings cannot be read: the line is under the language row, as there is no generated files row to carry it. */
export const DevelopLoadFailed: Story = {
  args: { develop: true },
  parameters: { queryData: [[keys.settings(), new ApiError(500, 'internal error')]] },
};
