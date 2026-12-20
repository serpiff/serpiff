import type { Meta, StoryObj } from '@storybook/react-vite';

import { Button } from './Button';
import type { VariantTone } from './Button';
import { ButtonRow } from './ButtonRow';
import styles from './Button.stories.module.css';

const meta = {
  title: 'Components/Button',
  component: Button,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Button>;

export default meta;
type Story = StoryObj<typeof meta>;

const KINDS = [
  { variant: 'primary', tone: 'accent' },
  { variant: 'primary', tone: 'ok' },
  { variant: 'primary', tone: 'ai' },
  { variant: 'primary', tone: 'warn' },
  { variant: 'primary', tone: 'danger' },
  { variant: 'secondary', tone: 'neutral' },
  { variant: 'secondary', tone: 'muted' },
  { variant: 'secondary', tone: 'danger' },
  { variant: 'link', tone: 'neutral' },
  { variant: 'link', tone: 'muted' },
  { variant: 'link', tone: 'accent' },
  { variant: 'link', tone: 'danger' },
] as const satisfies readonly VariantTone[];
type Kind = (typeof KINDS)[number];
const SIZES = ['xs', 'sm', 'md', 'lg'] as const;
type PreviewState = 'default' | 'hover' | 'focus' | 'disabled' | 'busy';
const STATES: PreviewState[] = ['default', 'hover', 'focus', 'disabled', 'busy'];

/** A rendered button whose state is shown permanently (docs/design.md §46 / §26). */
function Sample({ kind, size, state }: { kind: Kind; size: (typeof SIZES)[number]; state: PreviewState }) {
  return (
    <Button
      {...kind}
      size={size}
      data-preview-state={state === 'hover' || state === 'focus' ? state : undefined}
      disabled={state === 'disabled'}
      busy={state === 'busy'}
    >
      {state === 'busy' ? 'Running…' : 'Button'}
    </Button>
  );
}

/** Rows are variant x tone, columns are sizes; below it, one row per state (md). */
export const All: Story = {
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
          {KINDS.map((k) => (
            <tr key={`${k.variant}-${k.tone}`}>
              <th>
                {k.variant} / {k.tone}
              </th>
              {SIZES.map((s) => (
                <td key={s}>
                  <Sample kind={k} size={s} state="default" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.sub}>States (md)</p>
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
          {KINDS.map((k) => (
            <tr key={`${k.variant}-${k.tone}`}>
              <th>
                {k.variant} / {k.tone}
              </th>
              {STATES.map((s) => (
                <td key={s}>
                  <Sample kind={k} size="md" state={s} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.sub}>focusRing (focus state, md): outside / inside, in a frame with overflow: hidden</p>
      <div className={styles.clipRow}>
        {(['outside', 'inside'] as const).map((ring) => (
          <div key={ring} className={styles.clipBox}>
            <span>{ring}</span>
            <Button focusRing={ring} data-preview-state="focus">
              Button
            </Button>
          </div>
        ))}
      </div>
    </div>
  ),
};

/**
 * `ButtonRow`: [secondary, primary], with `start`, a destructive confirmation, primary only; then, in a
 * narrow box, a secondary `Button` in `start` (the buttons drop to the next line, at the right end) and a long
 * hint in `start` (the text wraps beside the buttons).
 */
export const Rows: Story = {
  render: () => (
    <div className={styles.page}>
      <div className={styles.box}>
        <ButtonRow>
          <Button>Cancel</Button>
          <Button variant="primary">Save</Button>
        </ButtonRow>
      </div>
      <div className={styles.box}>
        <ButtonRow start={<span className={styles.hint}>⌘Enter to save</span>}>
          <Button>Cancel</Button>
          <Button variant="primary">Save</Button>
        </ButtonRow>
      </div>
      <div className={styles.box}>
        <ButtonRow start={<span className={styles.hint}>3 selected</span>}>
          <Button>Cancel</Button>
          <Button variant="primary" tone="danger">
            Delete session
          </Button>
        </ButtonRow>
      </div>
      <div className={`${styles.box} ${styles.narrow}`}>
        <ButtonRow
          start={
            <span className={styles.hint}>
              This choice applies to every session in this repository and can be changed later in settings.
            </span>
          }
        >
          <Button>Cancel</Button>
          <Button variant="primary">Save</Button>
        </ButtonRow>
      </div>
      <div className={styles.box}>
        <ButtonRow>
          <Button variant="primary">Done</Button>
        </ButtonRow>
      </div>
    </div>
  ),
};
