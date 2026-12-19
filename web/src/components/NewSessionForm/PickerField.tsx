// The PR-number / Branch-name field of `NewSessionForm` (docs/design.md §1
// 「ピッカーの開き方」, Issue #494): looks like a text input but is a
// read-only button that opens the picker dialog. Click, Enter and Space open
// it natively (a button's own activation); a printable character typed on it
// opens it too, with that character as the dialog input's first one.
// Focusing alone never opens it: tabbing past would pop a dialog up, and
// the dialog's focus restore on close would open it again.

import type { Ref } from 'react';

import styles from './NewSessionForm.module.css';

interface Props {
  id: string;
  /** The `<label>`'s id: the accessible name reads "label + value". */
  labelId: string;
  /** `''` shows the placeholder. */
  value: string;
  placeholder: string;
  disabled: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  /** Added to the field's own class (the narrow sheet's 44px). */
  className?: string;
  /** `typed` is the character typed on the field, if that is what opened it. */
  onOpen: (typed?: string) => void;
}

export function PickerField({ id, labelId, value, placeholder, disabled, buttonRef, className, onOpen }: Props) {
  return (
    <button
      id={id}
      ref={buttonRef}
      type="button"
      className={`${styles.pickerField} ${value === '' ? styles.pickerFieldEmpty : ''} ${className ?? ''}`}
      aria-labelledby={`${labelId} ${id}`}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={() => onOpen()}
      onKeyDown={(e) => {
        // Space is the button's own activation (handled by `onClick`).
        if (
          e.key.length !== 1 ||
          e.key === ' ' ||
          e.ctrlKey ||
          e.metaKey ||
          e.altKey ||
          e.nativeEvent.isComposing
        ) {
          return;
        }
        // Not a shortcut for the app: its window-level keydown listener
        // skips real inputs, and this stands in for one.
        e.preventDefault();
        e.stopPropagation();
        onOpen(e.key);
      }}
    >
      <span className={styles.pickerFieldText}>{value === '' ? placeholder : value}</span>
    </button>
  );
}
