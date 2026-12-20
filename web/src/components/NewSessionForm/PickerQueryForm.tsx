// The input + `OK` row at the top of the PR / branch picker dialogs (docs/design.md
// §1 「ピッカーの開き方」). A real `<form>`: Enter in the input submits, and
// with `OK` disabled the browser does not submit at all, which is the "Enter
// does nothing" case. Focusing the input on open is the dialog's job (it
// must save the previously focused element first, and a child's effect runs
// before its parent's).

import type { ReactNode, Ref } from 'react';

import { useT } from '../../i18n';
import { EnterIcon } from '../Icons/EnterIcon';
import styles from './PickerQueryForm.module.css';

interface Props {
  inputRef: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder: string;
  canSubmit: boolean;
  onSubmit: () => void;
  /** The narrow screen's search page: a 16px input a thumb can hit. */
  narrow?: boolean;
  /** Under the row (the PR preview). */
  children?: ReactNode;
}

export function PickerQueryForm({
  inputRef,
  value,
  onChange,
  ariaLabel,
  placeholder,
  canSubmit,
  onSubmit,
  narrow = false,
  children,
}: Props) {
  const t = useT();
  return (
    <form
      className={narrow ? `${styles.form} ${styles.formNarrow}` : styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) onSubmit();
      }}
    >
      <div className={styles.row}>
        <input
          ref={inputRef}
          className={styles.input}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={ariaLabel}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        {/* An Enter glyph rather than a word: it does exactly what Enter in
            the input does (#494). Still named `OK` for assistive tech. */}
        <button
          type="submit"
          className={styles.ok}
          disabled={!canSubmit}
          aria-label={t('newSession.picker.ok')}
          title={t('newSession.picker.submitTitle')}
        >
          <EnterIcon size={14} />
        </button>
      </div>
      {children}
    </form>
  );
}
