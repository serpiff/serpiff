import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';

import { Button } from '../Button/Button';
import { Checkbox } from './Checkbox';
import styles from './Field.stories.module.css';
import { Select } from './Select';
import { TextArea } from './TextArea';
import { TextInput } from './TextInput';
import type { FieldSize } from './TextInput';

const meta = {
  title: 'Components/Field',
  component: TextInput,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof TextInput>;

export default meta;
type Story = StoryObj<typeof meta>;

const SIZES: FieldSize[] = ['md', 'sm'];
type PreviewState = 'default' | 'focus' | 'invalid' | 'invalid + focus' | 'disabled' | 'placeholder';
const STATES: PreviewState[] = ['default', 'focus', 'invalid', 'invalid + focus', 'disabled', 'placeholder'];

function Options() {
  return (
    <>
      <option>main</option>
      <option>feature/long-branch-name</option>
    </>
  );
}

const NONE = <span>—</span>;

function Part({ part, size, state, mono }: { part: string; size: FieldSize; state: PreviewState; mono?: boolean }) {
  const focus = state === 'focus' || state === 'invalid + focus' ? 'focus' : undefined;
  const invalid = state === 'invalid' || state === 'invalid + focus' || undefined;
  const disabled = state === 'disabled' || undefined;
  const value = state === 'placeholder' ? undefined : 'Sample text';
  const placeholder = state === 'placeholder' ? 'Placeholder' : undefined;
  switch (part) {
    case 'TextInput':
      return (
        <TextInput
          data-preview-state={focus}
          invalid={invalid}
          disabled={disabled}
          size={size}
          mono={mono}
          defaultValue={value}
          placeholder={placeholder}
          aria-label="Sample"
        />
      );
    case 'TextArea':
      return (
        <TextArea
          data-preview-state={focus}
          invalid={invalid}
          disabled={disabled}
          mono={mono}
          rows={2}
          defaultValue={value}
          placeholder={placeholder}
          aria-label="Sample"
        />
      );
    case 'Select':
      if (state === 'placeholder') return NONE;
      return (
        <Select data-preview-state={focus} invalid={invalid} disabled={disabled} size={size} aria-label="Sample">
          <Options />
        </Select>
      );
    default:
      // Checkbox has no `invalid` and no placeholder.
      if (state === 'placeholder' || invalid) return NONE;
      return <Checkbox data-preview-state={focus} disabled={disabled} size={size} label="Sample" defaultChecked />;
  }
}

const PARTS = ['TextInput', 'TextArea', 'Select', 'Checkbox'];

function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th />
          {head.map((h, i) => (
            <th key={i}>{h}</th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

/** Rows are parts, columns are sizes; then the states (md), `mono`, `hint`, and a row next to Buttons. */
export const All: Story = {
  args: {},
  render: () => (
    <div className={styles.page}>
      <Table head={SIZES}>
        {PARTS.map((p) => (
          <tr key={p}>
            <th>{p}</th>
            {SIZES.map((s) => (
              <td key={s} className={styles.cell}>
                <Part part={p} size={s} state="default" />
              </td>
            ))}
          </tr>
        ))}
      </Table>
      <p>States (md)</p>
      <Table head={STATES}>
        {PARTS.map((p) => (
          <tr key={p}>
            <th>{p}</th>
            {STATES.map((s) => (
              <td key={s} className={styles.cell}>
                <Part part={p} size="md" state={s} />
              </td>
            ))}
          </tr>
        ))}
      </Table>
      <p>mono</p>
      <Table head={SIZES}>
        {['TextInput', 'TextArea'].map((p) => (
          <tr key={p}>
            <th>{p}</th>
            {SIZES.map((s) => (
              <td key={s} className={styles.cell}>
                <Part part={p} size={s} state="default" mono />
              </td>
            ))}
          </tr>
        ))}
      </Table>
      <p>Checkbox hint</p>
      <Table head={SIZES}>
        <tr>
          <th>hint</th>
          {SIZES.map((s) => (
            <td key={s} className={styles.cell}>
              <Checkbox size={s} label="Sample" hint="A small explanation under the label." defaultChecked />
            </td>
          ))}
        </tr>
        <tr>
          <th>long label (wraps)</th>
          {SIZES.map((s) => (
            <td key={s} className={styles.cell}>
              <Checkbox
                size={s}
                label="I have read the terms and agree that this long sentence wraps onto a second and a third line."
                defaultChecked
              />
            </td>
          ))}
        </tr>
        <tr>
          <th>no label</th>
          {SIZES.map((s) => (
            <td key={s}>
              <Checkbox size={s} aria-label="Viewed" />
            </td>
          ))}
        </tr>
      </Table>
      <p>Next to Button (heights line up)</p>
      <Table head={SIZES}>
        <tr>
          <th>TextInput + Select + Button</th>
          {SIZES.map((s) => (
            <td key={s}>
              <div className={styles.inline}>
                <TextInput size={s} defaultValue="Sample" aria-label="Sample" />
                <Select size={s} aria-label="Sample">
                  <Options />
                </Select>
                <Button size={s}>Button</Button>
              </div>
            </td>
          ))}
        </tr>
      </Table>
    </div>
  ),
};
