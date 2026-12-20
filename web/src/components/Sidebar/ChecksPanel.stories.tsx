import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { ChecksInfo } from '../../api/types';
import { ANNOTATION_SEEDS, CHECKS_MIXED, CHECKS_NONE, CHECKS_PASSING, PROBE_FILES, SESSION_INFO } from '../../../.storybook/fixtures';
import { inSidebar } from '../../../.storybook/decorators';
import { ChecksPanel } from './ChecksPanel';

const SESSION_ID = SESSION_INFO.id;

function seeds(checks: ChecksInfo | Error | undefined) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    ...(checks ? [[keys.checks(SESSION_ID), checks] as const] : []),
  ] as const;
}

const meta = {
  title: 'Sidebar/ChecksPanel',
  component: ChecksPanel,
  args: { sessionId: SESSION_ID, active: true },
  argTypes: { sessionId: { control: false }, active: { control: false } },
  parameters: { queryData: seeds(CHECKS_MIXED) },
  decorators: [inSidebar(340, 520)],
} satisfies Meta<typeof ChecksPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every category in the server's order: failing, pending (queued and running), cancelled, success, neutral, skipped. Required marks, an Actions job (`CI / name`), a status with a description, one without a link. */
export const Default: Story = {};
export const AllPassing: Story = { parameters: { queryData: seeds(CHECKS_PASSING) } };
export const NoChecks: Story = { parameters: { queryData: seeds(CHECKS_NONE) } };
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
/** A check run whose annotations do not bind to the diff says so on its second line (`probe`: README.md is not a changed file; `test`: a runner's `.github`). */
export const OutsideTheDiff: Story = {
  parameters: { queryData: [...ANNOTATION_SEEDS, [keys.files(SESSION_ID), PROBE_FILES]] },
};
/** GitHub's message as it is, with the permissions a fine-grained token needs. */
export const Forbidden: Story = {
  parameters: { queryData: seeds(new ApiError(403, 'Resource not accessible by personal access token')) },
};
export const LoadFailed: Story = { parameters: { queryData: seeds(new ApiError(502, 'GitHub request failed')) } };
