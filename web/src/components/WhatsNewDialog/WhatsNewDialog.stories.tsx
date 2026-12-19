import type { Meta, StoryObj } from '@storybook/react-vite';

import { useAppStore } from '../../store';
import { WhatsNewView } from './WhatsNewDialog';

const meta = {
  title: 'Components/WhatsNewDialog',
  component: WhatsNewView,
  parameters: { layout: 'fullscreen' },
  args: { version: '0.2.7', language: 'en', onClose: () => {} },
} satisfies Meta<typeof WhatsNewView>;

export default meta;
type Story = StoryObj<typeof meta>;

const EN = `### Added

- The changes of a version are shown once after an update. See [the docs](https://serpiff.com/).
- A link that is not http(s) is plain text: [mail](mailto:support@serpiff.com).

### Changed

- The review list keeps its scroll position.

### Fixed

- A crash when a pull request has no commits.
`;

const JA = `### 追加

- 更新の後に、その版の変更点を一度だけ表示します。詳しくは[ドキュメント](https://serpiff.com/)を参照してください。
- http(s)以外のリンクは文字だけになります: [メール](mailto:support@serpiff.com)

### 変更

- レビューの一覧がスクロール位置を保つようになりました

### 修正

- コミットの無いプルリクエストで落ちる問題を修正しました
`;

/** Enough groups to need the body's scroll bar. */
function long(group: string, items: number): string {
  return Array.from({ length: 4 }, (_, g) => `### ${group} ${g + 1}\n\n${Array.from({ length: items }, (_, i) => `- Item ${g + 1}.${i + 1}`).join('\n')}`).join('\n\n');
}

export const English: Story = {
  args: { section: EN, language: 'en' },
  beforeEach: () => {
    useAppStore.setState({ language: 'en' });
    return () => useAppStore.setState({ language: 'en' });
  },
};

export const Japanese: Story = {
  args: { section: JA, language: 'ja' },
  beforeEach: () => {
    useAppStore.setState({ language: 'ja' });
    return () => useAppStore.setState({ language: 'en' });
  },
};

export const LongBody: Story = {
  args: { section: long('Group', 8), language: 'en' },
  beforeEach: () => {
    useAppStore.setState({ language: 'en' });
  },
};
