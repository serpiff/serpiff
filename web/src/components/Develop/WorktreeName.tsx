import { useT } from '../../i18n';
import { Button } from '../Button/Button';
import { TextInput } from '../Field/TextInput';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import styles from './WorktreeName.module.css';

interface Props {
  name: string;
  /** Where the worktree will be made (`developPathPreview`); `null` while the directory is not known. */
  pathPreview: string | null;
  /** Shows the `Name` field (`Change name` was pressed, or an error is about the name); else the path with `Change name`. */
  open: boolean;
  busy: boolean;
  /** `Change name` is off (a refusal is showing). */
  changeDisabled?: boolean;
  /** The closed form shows the bare path, not `Created at {path}` (the caller labels it). */
  plainPath?: boolean;
  /** The opened `Name` field takes the focus (default). Off when it opened by itself (an error about the name), so typing elsewhere goes on. */
  autoFocus?: boolean;
  onOpen: () => void;
  onChange: (name: string) => void;
}

/**
 * The path a new worktree will be made at, with `Change name` opening the `Name` field (docs/design.md §59 「作成」).
 * Shared by `New worktree` and `Move to Develop` (§59 「Review のセッションを Develop へ移す」).
 */
export function WorktreeName({ name, pathPreview, open, busy, changeDisabled = false, plainPath = false, autoFocus = true, onOpen, onChange }: Props) {
  const t = useT();
  if (open) {
    return (
      <div className={formStyles.field}>
        <label className={formStyles.label} htmlFor="nwd-name">
          {t('develop.dialog.name')}
        </label>
        <TextInput
          id="nwd-name"
          value={name}
          autoFocus={autoFocus}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(e) => onChange(e.target.value)}
        />
        {pathPreview !== null && (
          <span className={formStyles.hint} title={pathPreview}>
            {t('develop.dialog.path', { path: pathPreview })}
          </span>
        )}
      </div>
    );
  }
  if (pathPreview === null) return null;
  return (
    <div className={styles.pathRow}>
      <span className={`${plainPath ? '' : `${formStyles.hint} `}${styles.path}`} title={pathPreview}>
        {plainPath ? pathPreview : t('develop.dialog.path', { path: pathPreview })}
      </span>
      <Button variant="link" tone="accent" size="xs" disabled={busy || changeDisabled} onClick={onOpen}>
        {t('develop.dialog.changeName')}
      </Button>
    </div>
  );
}
