import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';

import { AllViewedIcon } from './AllViewedIcon';
import { ArrowDownIcon } from './ArrowDownIcon';
import { ArrowUpIcon } from './ArrowUpIcon';
import { BellIcon } from './BellIcon';
import { CallersIcon } from './CallersIcon';
import { CallsIcon } from './CallsIcon';
import { ChatPlusIcon } from './ChatPlusIcon';
import { CheckIcon } from './CheckIcon';
import { ChecksIcon } from './ChecksIcon';
import { ChevronDownIcon } from './ChevronDownIcon';
import { ClaudeIcon } from './ClaudeIcon';
import { CloseIcon } from './CloseIcon';
import { CommentsIcon } from './CommentsIcon';
import { CommitIcon } from './CommitIcon';
import { ConversationIcon } from './ConversationIcon';
import { CopyIcon } from './CopyIcon';
import { RewindIcon } from './RewindIcon';
import { DevelopModeIcon } from './DevelopModeIcon';
import { DiffLayoutIcon } from './DiffLayoutIcon';
import { DownloadIcon } from './DownloadIcon';
import { EditIcon } from './EditIcon';
import { EnterIcon } from './EnterIcon';
import { EnvelopeIcon } from './EnvelopeIcon';
import { ExclamationIcon } from './ExclamationIcon';
import { EyeIcon } from './EyeIcon';
import { EyeOffIcon } from './EyeOffIcon';
import { FeedbackIcon } from './FeedbackIcon';
import { FileDiffIcon } from './FileDiffIcon';
import { FilesIcon } from './FilesIcon';
import { FoldAllIcon } from './FoldAllIcon';
import { HistoryBackIcon } from './HistoryBackIcon';
import { HistoryForwardIcon } from './HistoryForwardIcon';
import { ImageIcon } from './ImageIcon';
import { JumpIcon } from './JumpIcon';
import { KeyboardIcon } from './KeyboardIcon';
import { MicIcon } from './MicIcon';
import { MoreIcon } from './MoreIcon';
import { PaperclipIcon } from './PaperclipIcon';
import { PhoneIcon } from './PhoneIcon';
import { PinIcon } from './PinIcon';
import { PrDraftIcon } from './PrDraftIcon';
import { CatIcon } from './CatIcon';
import { ClockIcon } from './ClockIcon';
import { LibrarianIcon } from './LibrarianIcon';
import { MessengerIcon } from './MessengerIcon';
import { PrOpenIcon } from './PrOpenIcon';
import { RobotIcon } from './RobotIcon';
import { PlusIcon } from './PlusIcon';
import { SplitIcon } from './SplitIcon';
import { NewWindowIcon } from './NewWindowIcon';
import { PopoutIcon } from './PopoutIcon';
import { CoffeeIcon } from './CoffeeIcon';
import { PowerIcon } from './PowerIcon';
import { PuzzleIcon } from './PuzzleIcon';
import { QuestionsIcon } from './QuestionsIcon';
import { RefreshIcon } from './RefreshIcon';
import { RenderedIcon } from './RenderedIcon';
import { RepoIcon } from './RepoIcon';
import { RestoreIcon } from './RestoreIcon';
import { ReviewApprovedIcon } from './ReviewApprovedIcon';
import { ReviewChangesRequestedIcon } from './ReviewChangesRequestedIcon';
import { ReviewCommentedIcon } from './ReviewCommentedIcon';
import { ReviewIcon } from './ReviewIcon';
import { ReviewModeIcon } from './ReviewModeIcon';
import { ReviewersIcon } from './ReviewersIcon';
import { ReviewStateIcon } from './ReviewStateIcon';
import { SearchIcon } from './SearchIcon';
import { SettingsIcon } from './SettingsIcon';
import { StopIcon } from './StopIcon';
import { SuggestionsIcon } from './SuggestionsIcon';
import { TerminalIcon } from './TerminalIcon';
import { TrashIcon } from './TrashIcon';
import { WarningIcon } from './WarningIcon';
import { WrenchIcon } from './WrenchIcon';

// docs/design.md §26: every icon in this directory, side by side. An icon
// whose look depends on a prop is listed once per state. (The `play` prop of
// the Calls / Callers / Conversation / Files / Suggestions icons only starts an
// entrance animation; it is not a state, so it is not listed. ChecksIcon's `play` draws the
// state's own shape, so it is listed beside each state.)

interface Entry {
  name: string;
  render: (size: number) => ReactNode;
}

const ENTRIES: Entry[] = [
  { name: 'AllViewedIcon', render: (s) => <AllViewedIcon size={s * 3} /> },
  { name: 'ArrowDownIcon', render: (s) => <ArrowDownIcon size={s} /> },
  { name: 'ArrowUpIcon', render: (s) => <ArrowUpIcon size={s} /> },
  { name: 'BellIcon', render: (s) => <BellIcon size={s} /> },
  { name: 'CallersIcon', render: (s) => <CallersIcon size={s} /> },
  { name: 'CallsIcon', render: (s) => <CallsIcon size={s} /> },
  { name: 'CallsIcon flipped', render: (s) => <CallsIcon size={s} flipped /> },
  { name: 'CheckIcon', render: (s) => <CheckIcon size={s} /> },
  { name: 'ChecksIcon neutral', render: (s) => <ChecksIcon size={s} /> },
  { name: 'ChecksIcon failing', render: (s) => <ChecksIcon size={s} state="failing" /> },
  { name: 'ChecksIcon pending', render: (s) => <ChecksIcon size={s} state="pending" /> },
  { name: 'ChecksIcon success', render: (s) => <ChecksIcon size={s} state="success" /> },
  { name: 'ChecksIcon neutral play', render: (s) => <ChecksIcon size={s} play /> },
  { name: 'ChecksIcon failing play', render: (s) => <ChecksIcon size={s} state="failing" play /> },
  { name: 'ChecksIcon pending play', render: (s) => <ChecksIcon size={s} state="pending" play /> },
  { name: 'ChecksIcon success play', render: (s) => <ChecksIcon size={s} state="success" play /> },
  { name: 'ChevronDownIcon', render: (s) => <ChevronDownIcon size={s} /> },
  { name: 'CloseIcon', render: (s) => <CloseIcon size={s} /> },
  { name: 'CommentsIcon', render: (s) => <CommentsIcon size={s} /> },
  { name: 'CommentsIcon hidden', render: (s) => <CommentsIcon size={s} hidden /> },
  { name: 'CommitIcon', render: (s) => <CommitIcon size={s} /> },
  { name: 'ChatPlusIcon', render: (s) => <ChatPlusIcon size={s} /> },
  { name: 'ConversationIcon', render: (s) => <ConversationIcon size={s} /> },
  { name: 'CopyIcon', render: (s) => <CopyIcon size={s} /> },
  { name: 'RewindIcon', render: (s) => <RewindIcon size={s} /> },
  { name: 'DevelopModeIcon', render: (s) => <DevelopModeIcon size={s} /> },
  { name: 'DevelopModeIcon 12px (session list)', render: () => <DevelopModeIcon size={12} /> },
  { name: 'DiffLayoutIcon split', render: (s) => <DiffLayoutIcon size={s} layout="split" /> },
  { name: 'DiffLayoutIcon unified', render: (s) => <DiffLayoutIcon size={s} layout="unified" /> },
  { name: 'DiffLayoutIcon auto-unified', render: (s) => <DiffLayoutIcon size={s} layout="unified" auto /> },
  { name: 'DownloadIcon', render: (s) => <DownloadIcon size={s} /> },
  { name: 'EditIcon', render: (s) => <EditIcon size={s} /> },
  { name: 'EnterIcon', render: (s) => <EnterIcon size={s} /> },
  { name: 'EnvelopeIcon', render: (s) => <EnvelopeIcon height={s} /> },
  { name: 'ExclamationIcon', render: (s) => <ExclamationIcon size={s} /> },
  { name: 'EyeIcon', render: (s) => <EyeIcon size={s} /> },
  { name: 'EyeIcon closed', render: (s) => <EyeIcon size={s} closed /> },
  { name: 'EyeOffIcon', render: (s) => <EyeOffIcon size={s} /> },
  { name: 'FeedbackIcon', render: (s) => <FeedbackIcon size={s} /> },
  { name: 'FileDiffIcon', render: (s) => <FileDiffIcon size={s} /> },
  { name: 'FilesIcon', render: (s) => <FilesIcon size={s} /> },
  { name: 'FoldAllIcon', render: (s) => <FoldAllIcon size={s} folded={false} /> },
  { name: 'FoldAllIcon folded', render: (s) => <FoldAllIcon size={s} folded /> },
  { name: 'HistoryBackIcon', render: (s) => <HistoryBackIcon size={s} /> },
  { name: 'HistoryForwardIcon', render: (s) => <HistoryForwardIcon size={s} /> },
  { name: 'ImageIcon', render: (s) => <ImageIcon size={s} /> },
  { name: 'JumpIcon', render: (s) => <JumpIcon size={s} /> },
  { name: 'KeyboardIcon', render: (s) => <KeyboardIcon size={s} /> },
  { name: 'MoreIcon', render: (s) => <MoreIcon size={s} /> },
  { name: 'PaperclipIcon', render: (s) => <PaperclipIcon size={s} /> },
  { name: 'MicIcon', render: (s) => <MicIcon size={s} /> },
  { name: 'PhoneIcon', render: (s) => <PhoneIcon size={s} /> },
  { name: 'PinIcon', render: (s) => <PinIcon size={s} /> },
  { name: 'PinIcon filled', render: (s) => <PinIcon size={s} filled /> },
  { name: 'RobotIcon', render: (s) => <RobotIcon size={s} /> },
  { name: 'ClockIcon', render: (s) => <ClockIcon size={s} /> },
  { name: 'CatIcon', render: (s) => <CatIcon size={s} /> },
  { name: 'MessengerIcon', render: (s) => <MessengerIcon size={s} /> },
  { name: 'LibrarianIcon', render: (s) => <LibrarianIcon size={s} /> },
  { name: 'PrOpenIcon', render: (s) => <PrOpenIcon size={s} /> },
  { name: 'PrDraftIcon', render: (s) => <PrDraftIcon size={s} /> },
  { name: 'PlusIcon', render: (s) => <PlusIcon size={s} /> },
  { name: 'SplitIcon', render: (s) => <SplitIcon size={s} /> },
  { name: 'PopoutIcon', render: (s) => <PopoutIcon size={s} /> },
  { name: 'NewWindowIcon', render: (s) => <NewWindowIcon size={s} /> },
  { name: 'CoffeeIcon', render: (s) => <CoffeeIcon size={s} /> },
  { name: 'CoffeeIcon steam', render: (s) => <CoffeeIcon size={s} steam /> },
  { name: 'PowerIcon', render: (s) => <PowerIcon size={s} /> },
  { name: 'PuzzleIcon', render: (s) => <PuzzleIcon size={s} /> },
  { name: 'QuestionsIcon', render: (s) => <QuestionsIcon size={s} /> },
  { name: 'RefreshIcon', render: (s) => <RefreshIcon size={s} /> },
  { name: 'RenderedIcon rendered', render: (s) => <RenderedIcon size={s} rendered /> },
  { name: 'RenderedIcon raw', render: (s) => <RenderedIcon size={s} rendered={false} /> },
  { name: 'RepoIcon', render: (s) => <RepoIcon size={s} /> },
  { name: 'RestoreIcon', render: (s) => <RestoreIcon size={s} /> },
  { name: 'ReviewApprovedIcon', render: (s) => <ReviewApprovedIcon size={s} /> },
  { name: 'ReviewChangesRequestedIcon', render: (s) => <ReviewChangesRequestedIcon size={s} /> },
  { name: 'ReviewCommentedIcon', render: (s) => <ReviewCommentedIcon size={s} /> },
  { name: 'ReviewIcon', render: (s) => <ReviewIcon size={s} /> },
  { name: 'ReviewModeIcon', render: (s) => <ReviewModeIcon size={s} /> },
  { name: 'ReviewStateIcon approved', render: (s) => <ReviewStateIcon size={s} state="approved" /> },
  {
    name: 'ReviewStateIcon changes_requested',
    render: (s) => <ReviewStateIcon size={s} state="changes_requested" />,
  },
  { name: 'ReviewStateIcon commented', render: (s) => <ReviewStateIcon size={s} state="commented" /> },
  { name: 'ReviewStateIcon null (renders nothing)', render: (s) => <ReviewStateIcon size={s} state={null} /> },
  { name: 'ReviewersIcon', render: (s) => <ReviewersIcon size={s} /> },
  { name: 'SearchIcon', render: (s) => <SearchIcon size={s} /> },
  { name: 'SettingsIcon', render: (s) => <SettingsIcon size={s} /> },
  { name: 'StopIcon', render: (s) => <StopIcon size={s} /> },
  { name: 'SuggestionsIcon', render: (s) => <SuggestionsIcon size={s} /> },
  { name: 'ClaudeIcon', render: (s) => <ClaudeIcon size={s} /> },
  { name: 'TerminalIcon', render: (s) => <TerminalIcon size={s} /> },
  { name: 'TrashIcon', render: (s) => <TrashIcon size={s} /> },
  { name: 'WarningIcon', render: (s) => <WarningIcon height={s} /> },
  { name: 'WrenchIcon', render: (s) => <WrenchIcon size={s} /> },
];

function IconGrid({ size }: { size: number }) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
        gap: 12,
        padding: 16,
        color: 'var(--text)',
        background: 'var(--bg)',
        fontFamily: 'var(--font-sans)',
      }}
    >
      {ENTRIES.map((e) => (
        <div
          key={e.name}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: 8,
            border: '1px solid var(--border)',
            borderRadius: 6,
          }}
        >
          <span style={{ minWidth: 36, display: 'inline-flex', justifyContent: 'center' }}>{e.render(size)}</span>
          <span style={{ fontSize: 12, color: 'var(--text-muted)', wordBreak: 'break-all' }}>{e.name}</span>
        </div>
      ))}
    </div>
  );
}

const meta = {
  title: 'Icons/All',
  component: IconGrid,
  parameters: { layout: 'fullscreen' },
  args: { size: 20 },
  argTypes: { size: { control: { type: 'range', min: 10, max: 48, step: 1 } } },
} satisfies Meta<typeof IconGrid>;

export default meta;
type Story = StoryObj<typeof meta>;

export const All: Story = {};
