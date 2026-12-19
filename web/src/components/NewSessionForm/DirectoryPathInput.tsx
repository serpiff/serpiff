// A path text field with a native `Browse…` button beside it (docs/design.md
// §17 「IPC」), shared by `NewRepositoryDialog` and `NewSessionForm`'s
// Existing path field. The button only exists inside the app window
// (`canPickDirectory`); in a browser this is just the input.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useT } from '../../i18n';
import type { ErrorMark } from '../../lib/errorMark';
import { canPickDirectory, pickDirectory } from '../../lib/tauri';
import { Button } from '../Button/Button';
import { TextInput } from '../Field/TextInput';
import type { TextInputProps } from '../Field/TextInput';
import styles from './DirectoryPathInput.module.css';

/** What a form's `onPicked` decides about a just-picked directory. */
export interface PickedOutcome {
  /** Put this in the field instead of the picked path. */
  path?: string;
  /** Show this in the form's error line; the path stays in the field. */
  error?: ErrorMark;
}

interface Props
  extends Omit<TextInputProps, 'value' | 'onChange' | 'className' | 'ref'> {
  value: string;
  onChange: (value: string) => void;
  /** A picker failure, or an `onPicked` check's error, shown by the caller
   * in its own error line. `null` clears it when a new pick starts. */
  onPickError: (error: ErrorMark | null) => void;
  /** Runs right after a directory is picked (never for typing), while the
   * Browse button stays disabled: the form's check of the pick (docs/design.md
   * §17 「IPC」). A rejection is shown like a picker failure, with the picked
   * path left in the field. */
  onPicked?: (picked: string) => Promise<PickedOutcome | undefined>;
  /** The caller's own handle on the input (e.g. to focus it on mount). */
  inputRef?: RefObject<HTMLInputElement | null>;
}

// Tauri's `invoke` usually rejects with a plain string (a denied permission,
// a plugin error), not an `Error`.
function pickErrorMark(err: unknown): ErrorMark {
  if (typeof err === 'string') return { raw: err };
  return err instanceof Error ? { raw: err.message } : { key: 'common.folderChooserFailed' };
}

export function DirectoryPathInput({
  value,
  onChange,
  onPickError,
  onPicked,
  inputRef,
  ...inputProps
}: Props) {
  const t = useT();
  const ownRef = useRef<HTMLInputElement | null>(null);
  const [picking, setPicking] = useState(false);
  const mounted = useRef(true);
  // Bumped on every `input` event (pastes, IME and undo included), so a slow
  // `onPicked` check can tell the user has since edited the field. A caller
  // rewriting `value` directly is not counted.
  const edits = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Computed per render, not per mount: cheap, and it keeps the button in
  // step with the token having been captured by the time this renders.
  const canBrowse = canPickDirectory();

  // Stable, so React doesn't detach and re-attach the ref on every render.
  const setRefs = useCallback(
    (el: HTMLInputElement | null) => {
      ownRef.current = el;
      if (inputRef) inputRef.current = el;
    },
    [inputRef],
  );

  async function handleBrowse() {
    onPickError(null);
    setPicking(true);
    try {
      const picked = await pickDirectory(value.trim() === '' ? undefined : value.trim());
      if (picked !== null) {
        // The pick goes in at once, so it stays if the check fails.
        onChange(picked);
        const editsBefore = edits.current;
        let outcome: PickedOutcome | undefined;
        try {
          outcome = await onPicked?.(picked);
        } catch (err) {
          outcome = { error: pickErrorMark(err) };
        }
        // Unmounted (e.g. the field was switched away) or typed over since:
        // the result no longer describes what is in the field.
        if (!mounted.current || edits.current !== editsBefore) return;
        if (outcome?.path !== undefined) onChange(outcome.path);
        if (outcome?.error !== undefined) onPickError(outcome.error);
      }
    } catch (err) {
      onPickError(pickErrorMark(err));
    } finally {
      setPicking(false);
      // Also on cancel/failure: the button just went disabled, which would
      // otherwise drop focus to the body.
      ownRef.current?.focus();
    }
  }

  return (
    <div className={styles.row}>
      <TextInput
        {...inputProps}
        ref={setRefs}
        className={styles.input}
        value={value}
        onChange={(e) => {
          edits.current += 1;
          onChange(e.target.value);
        }}
      />
      {canBrowse && (
        <Button onClick={handleBrowse} disabled={picking}>
          {t('common.browse')}
        </Button>
      )}
    </div>
  );
}
