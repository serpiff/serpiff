import type { BotMemoryFile } from '../../api/types';
import { useT } from '../../i18n';
import { fileText, isMemoryFolderFile, orderedFiles } from '../../lib/botMemory';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import botStyles from './BotDialog.module.css';
import styles from './MemoryDialog.module.css';

/** What the owner is editing: the file, the text in the box, the text it started from, and the hash it started from (what Save names as `base`). */
export interface MemoryEdit {
  path: string;
  text: string;
  original: string;
  base: string;
  /** The server answered 409 `memory_changed` to the last save, at this time (ms): Overwrite needs the hash of a read made since. */
  conflict: number | null;
}

export interface MemoryFilesPaneProps {
  /** `undefined` until what the server has is read. */
  files: readonly BotMemoryFile[] | undefined;
  selected: string;
  onSelect: (path: string) => void;
  edit: MemoryEdit | null;
  /** The file under edit is not what the edit started from (read again, or refused on saving). */
  changedOnDisk: boolean;
  /** Overwrite has the hash of what is there now to name. */
  canOverwrite: boolean;
  onEditStart: () => void;
  onEditText: (text: string) => void;
  onEditCancel: () => void;
  onSave: () => void;
  onReload: () => void;
  onOverwrite: () => void;
  deleting: boolean;
  onDeleteAsk: () => void;
  onDeleteConfirm: () => void;
  onDeleteCancel: () => void;
  /** Asks whether to throw away an unsaved edit (leaving the dialog or the file). */
  discarding: boolean;
  onDiscardYes: () => void;
  onDiscardKeep: () => void;
  error: string | null;
  busy: boolean;
  onOpenFolder: () => void;
}

/** The "Soul・記憶" tab (docs/design.md §84): the files on the left, the chosen one on the right in a monospace view, or in a box while it is edited. */
export function MemoryFilesPane(p: MemoryFilesPaneProps) {
  const t = useT();
  const files = orderedFiles(p.files ?? []);
  const top = files.filter((f) => !isMemoryFolderFile(f.path));
  const under = files.filter((f) => isMemoryFolderFile(f.path));
  const file = files.find((f) => f.path === p.selected);
  const text = file === undefined ? null : fileText(file);
  const editing = p.edit !== null && p.edit.path === p.selected;
  const item = (f: BotMemoryFile, label: string, nested: boolean) => (
    <li key={f.path}>
      <button
        type="button"
        className={`${styles.fileButton}${nested ? ` ${styles.nested}` : ''}`}
        aria-current={f.path === p.selected ? 'true' : undefined}
        title={f.path}
        data-memory-file={f.path}
        onClick={() => p.onSelect(f.path)}
      >
        {label}
      </button>
    </li>
  );
  return (
    <div className={styles.files}>
      <nav className={styles.list} aria-label={t('memory.files.aria')}>
        <ul>
          {top.map((f) => item(f, f.path, false))}
          <li className={styles.folder}>{t('memory.files.folder')}</li>
          {under.length === 0 && <li className={styles.noneUnder}>{t('memory.files.none')}</li>}
          {under.map((f) => item(f, f.path.slice('memory/'.length), true))}
        </ul>
      </nav>
      <section className={styles.viewer} aria-label={p.selected}>
        <div className={styles.viewerHead}>
          <span className={styles.path}>{p.selected}</span>
          {file !== undefined && text !== null && !editing && (
            <ButtonRow>
              {isMemoryFolderFile(file.path) && (
                <Button size="xs" tone="danger" disabled={p.busy || p.deleting} onClick={p.onDeleteAsk}>
                  {t('common.delete')}
                </Button>
              )}
              <Button size="xs" disabled={p.busy || p.edit !== null} onClick={p.onEditStart}>
                {t('common.edit')}
              </Button>
            </ButtonRow>
          )}
        </div>
        {p.discarding && (
          <div className={styles.band} role="group" aria-label={t('memory.discard.confirm')} data-memory-discard>
            <span>{t('memory.discard.confirm')}</span>
            <Button size="xs" variant="primary" tone="danger" onClick={p.onDiscardYes}>
              {t('memory.discard.yes')}
            </Button>
            <Button size="xs" autoFocus onClick={p.onDiscardKeep}>
              {t('memory.discard.keep')}
            </Button>
          </div>
        )}
        {p.deleting && (
          <div className={styles.band} role="group" aria-label={t('common.delete')} data-memory-delete>
            <span>{t('memory.delete.confirm', { path: p.selected })}</span>
            <Button size="xs" variant="primary" tone="danger" disabled={p.busy} onClick={p.onDeleteConfirm}>
              {t('common.delete')}
            </Button>
            <Button size="xs" autoFocus disabled={p.busy} onClick={p.onDeleteCancel}>
              {t('common.cancel')}
            </Button>
          </div>
        )}
        {p.edit !== null && p.changedOnDisk && (
          <div className={styles.bandWarn} role="alert" data-memory-changed>
            <span>⚠ {t('memory.changed')}</span>
            <Button size="xs" disabled={p.busy} title={t('memory.changed.reloadTitle')} onClick={p.onReload}>
              {t('memory.changed.reload')}
            </Button>
            <Button size="xs" disabled={p.busy || !p.canOverwrite} title={t('memory.changed.overwriteTitle')} onClick={p.onOverwrite}>
              {t('memory.changed.overwrite')}
            </Button>
          </div>
        )}
        {p.files === undefined ? (
          <p className={styles.hint}>{t('memory.loading')}</p>
        ) : editing ? (
          <>
            <TextArea
              mono
              className={styles.editor}
              aria-label={t('memory.edit.label', { path: p.selected })}
              value={p.edit!.text}
              disabled={p.busy}
              spellCheck={false}
              autoFocus
              onChange={(e) => p.onEditText(e.target.value)}
            />
            <ButtonRow>
              <Button disabled={p.busy} onClick={p.onEditCancel}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" busy={p.busy} disabled={p.busy || p.changedOnDisk} onClick={p.onSave}>
                {t('common.save')}
              </Button>
            </ButtonRow>
          </>
        ) : file === undefined ? (
          <p className={styles.hint} data-memory-missing>
            {t('memory.file.missing')}
          </p>
        ) : text === null ? (
          <div className={styles.hint} data-memory-nocontent>
            <p>{file.link ? t('memory.file.link') : t('memory.file.tooLarge')}</p>
            <Button size="xs" onClick={p.onOpenFolder}>
              {t('bots.row.openFolder')}
            </Button>
          </div>
        ) : (
          <pre className={styles.content} data-memory-content>
            {text === '' ? t('memory.file.empty') : text}
          </pre>
        )}
        {p.error !== null && (
          <p className={botStyles.warn} role="alert" data-memory-error>
            {p.error}
          </p>
        )}
      </section>
    </div>
  );
}
