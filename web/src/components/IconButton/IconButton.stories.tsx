import type { Meta, StoryObj } from '@storybook/react-vite';

import { CloseButton } from './CloseButton';
import { IconButton } from './IconButton';
import type { IconButtonFrame, IconButtonSize, IconButtonTone } from './IconButton';
import styles from './IconButton.stories.module.css';

const meta = {
  title: 'Components/IconButton',
  component: IconButton,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof IconButton>;

export default meta;
type Story = StoryObj<typeof meta>;

const SIZES: IconButtonSize[] = [16, 20, 22, 24];
const FRAMES: IconButtonFrame[] = ['outline', 'ghost'];
const TONES: IconButtonTone[] = ['neutral', 'muted', 'danger'];
/** The icon size a caller would pick for each button size (docs/design.md §51). */
const ICON: Record<IconButtonSize, number> = { 16: 9, 20: 12, 22: 14, 24: 14 };

type PreviewState =
  | 'default'
  | 'hover'
  | 'focus'
  | 'disabled'
  | 'disabled + hover'
  | 'aria-disabled'
  | 'pressed'
  | 'pressed + hover'
  | 'stateInIcon';
const STATES: PreviewState[] = [
  'default',
  'hover',
  'focus',
  'disabled',
  'disabled + hover',
  'aria-disabled',
  'pressed',
  'pressed + hover',
  'stateInIcon',
];

/** A placeholder icon: a ring. */
function Dot({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 10 10" width={size} height={size} aria-hidden="true" focusable="false">
      <circle cx="5" cy="5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function Sample({
  size,
  frame,
  tone,
  state,
}: {
  size: IconButtonSize;
  frame: IconButtonFrame;
  tone: IconButtonTone;
  state: PreviewState;
}) {
  const common = {
    label: 'Sample',
    size,
    frame,
    tone,
    'data-preview-state': state === 'focus' ? 'focus' : state.endsWith('hover') ? 'hover' : undefined,
    disabled: state === 'disabled' || state === 'disabled + hover',
    'aria-disabled': state === 'aria-disabled' || undefined,
  };
  const icon = <Dot size={ICON[size]} />;
  if (state === 'stateInIcon') {
    return (
      <IconButton {...common} pressed stateInIcon>
        {icon}
      </IconButton>
    );
  }
  return (
    <IconButton {...common} pressed={state.startsWith('pressed') ? true : undefined}>
      {icon}
    </IconButton>
  );
}

/** Rows are frame x tone, columns are sizes; then one row per state (22px), and the CloseButton. */
export const All: Story = {
  args: { label: 'Sample' },
  render: () => (
    <div className={styles.page}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            {SIZES.map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {FRAMES.flatMap((f) =>
            TONES.map((t) => (
              <tr key={`${f}-${t}`}>
                <th>
                  {f} / {t}
                </th>
                {SIZES.map((s) => (
                  <td key={s}>
                    <Sample size={s} frame={f} tone={t} state="default" />
                  </td>
                ))}
              </tr>
            )),
          )}
        </tbody>
      </table>
      <p className={styles.sub}>States (22)</p>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            {STATES.map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {FRAMES.flatMap((f) =>
            TONES.map((t) => (
              <tr key={`${f}-${t}`}>
                <th>
                  {f} / {t}
                </th>
                {STATES.map((s) => (
                  <td key={s}>
                    <Sample size={22} frame={f} tone={t} state={s} />
                  </td>
                ))}
              </tr>
            )),
          )}
        </tbody>
      </table>
      <p className={styles.sub}>focusRing (focus state, 22): outside / inside, in a 26px frame with overflow: hidden (the search box)</p>
      <div className={styles.clipRow}>
        {(['outside', 'inside'] as const).map((ring) => (
          <div key={ring} className={styles.clipBox}>
            <span>{ring}</span>
            <IconButton label="Sample" focusRing={ring} data-preview-state="focus">
              <Dot size={ICON[22]} />
            </IconButton>
          </div>
        ))}
      </div>
      <p className={styles.sub}>CloseButton</p>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            {SIZES.map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>ghost / muted</th>
            {SIZES.map((s) => (
              <td key={s}>
                <CloseButton size={s} />
              </td>
            ))}
          </tr>
          <tr>
            <th>outline / neutral</th>
            {SIZES.map((s) => (
              <td key={s}>
                <CloseButton size={s} frame="outline" tone="neutral" />
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  ),
};
