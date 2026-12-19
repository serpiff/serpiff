import { useEffect, useId, useState } from 'react';

import { useBotGithub, useMarkSchedulesSeen, useRepos, useSaveBotGithub } from '../../api/queries';
import type { BotGithub, BotRecord, RepoRecord } from '../../api/types';
import { useT } from '../../i18n';
import { anyKindOn, canSaveGithub, formOfGithub, GITHUB_KINDS, type GithubForm, githubBodyOf, githubEdited, githubPatchOf, lastLookText } from '../../lib/botGithub';
import { botErrorText, isBotGone } from '../../lib/bots';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import botStyles from './BotDialog.module.css';
import styles from './GithubDialog.module.css';

/** What the list of repositories needs of a registered one. */
export type GithubRepoChoice = Pick<RepoRecord, 'id' | 'owner' | 'name' | 'path'>;

export interface GithubDialogViewProps {
  botName: string;
  /** `undefined` until what the server has is read. */
  form: GithubForm | undefined;
  onForm: (form: GithubForm) => void;
  /** The registered repositories (`undefined` until read). */
  repos: readonly GithubRepoChoice[] | undefined;
  loadError: string | null;
  /** Reading the registered repositories failed. */
  reposError?: boolean;
  /** The owner changed something from what the server has: Save has nothing to send before. */
  edited: boolean;
  /** The last look at GitHub for this bot, as the server has it (an ISO timestamp), and what went wrong with it. */
  checkedAt: string | null;
  error: string | null;
  saveError: string | null;
  busy: boolean;
  now?: Date;
  onSave: () => void;
  onClose: () => void;
}

/** The dialog as drawn (docs/design.md §81): everything comes in as props, so Storybook can show each state; `GithubDialog` wires it to the requests. */
export function GithubDialogView(p: GithubDialogViewProps) {
  const t = useT();
  const lang = useAppStore((st) => st.language);
  const now = p.now ?? new Date();
  const groupId = useId();
  const registered = (p.repos ?? []).map((r) => r.id);
  const form = p.form;
  // "All" needs no list of repositories; "choose" does.
  const listed = p.repos !== undefined;
  const saveable = p.edited && form !== undefined && (form.scope === 'all' || listed) && canSaveGithub(form, registered);
  const needsPick = form !== undefined && listed && anyKindOn(form) && form.scope === 'selected' && !canSaveGithub(form, registered);
  const look = form === undefined ? null : lastLookText(p.checkedAt, anyKindOn(form), now, lang, t);
  const set = (patch: Partial<GithubForm>) => {
    if (form !== undefined) p.onForm({ ...form, ...patch });
  };
  return (
    <Dialog title={t('github.title', { name: p.botName })} size="md" busy={p.busy} onClose={p.onClose}>
      <form
        className={botStyles.body}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (saveable && !p.busy) p.onSave();
        }}
      >
        {p.loadError !== null && (
          <p className={botStyles.warn} role="alert">
            {p.loadError}
          </p>
        )}
        {form === undefined && p.loadError === null && <p className={styles.repoHint}>{t('github.loading')}</p>}
        {form !== undefined && (
          <>
            <fieldset className={styles.group}>
              <legend className={styles.legend}>{t('github.heading')}</legend>
              {GITHUB_KINDS.map((kind) => (
                <Checkbox key={kind} label={t(`github.kind.${kind}`)} checked={form[kind]} disabled={p.busy} data-github-kind={kind} onChange={(e) => set({ [kind]: e.target.checked })} />
              ))}
            </fieldset>
            <fieldset className={styles.group} aria-describedby={needsPick ? `${groupId}-pick` : undefined}>
              <legend className={styles.legend}>{t('github.repos')}</legend>
              <label className={styles.option}>
                <input type="radio" name={`${groupId}-scope`} checked={form.scope === 'all'} disabled={p.busy} data-github-scope="all" onChange={() => set({ scope: 'all' })} />
                <span>{t('github.repos.all')}</span>
              </label>
              <label className={styles.option}>
                <input type="radio" name={`${groupId}-scope`} checked={form.scope === 'selected'} disabled={p.busy} data-github-scope="selected" onChange={() => set({ scope: 'selected' })} />
                <span>{t('github.repos.selected')}</span>
              </label>
              {form.scope === 'selected' && (
                <div className={styles.repos} role="group" aria-label={t('github.repos')}>
                  {p.repos === undefined ? (
                    <p className={p.reposError === true ? styles.repoHintWarn : styles.repoHint} data-github-repos-error={p.reposError === true ? '' : undefined}>
                      {p.reposError === true ? t('github.repos.loadFailed') : t('github.loading')}
                    </p>
                  ) : p.repos.length === 0 ? (
                    <p className={styles.repoHint}>{t('github.repos.none')}</p>
                  ) : (
                    p.repos.map((r) => (
                      <Checkbox
                        key={r.id}
                        label={`${r.owner}/${r.name}`}
                        title={r.path}
                        checked={form.selected.includes(r.id)}
                        disabled={p.busy}
                        data-github-repo={r.id}
                        onChange={(e) => set({ selected: e.target.checked ? [...form.selected, r.id] : form.selected.filter((id) => id !== r.id) })}
                      />
                    ))
                  )}
                  {needsPick && (
                    <p id={`${groupId}-pick`} className={styles.repoHintWarn} data-github-pick>
                      {t('github.repos.pick')}
                    </p>
                  )}
                </div>
              )}
            </fieldset>
            <p className={styles.notice}>{t('github.notice')}</p>
          </>
        )}
        {p.saveError !== null && (
          <p className={botStyles.warn} role="alert">
            {p.saveError}
          </p>
        )}
        <div className={styles.footer}>
          <div className={styles.status}>
            {look !== null && (
              <p className={styles.checked} data-github-checked>
                {look}
              </p>
            )}
            {p.error !== null && (
              <p className={styles.error} role="status" data-github-error>
                {t('github.error', { error: p.error })}
              </p>
            )}
          </div>
          <ButtonRow>
            <Button onClick={p.onClose} disabled={p.busy}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" busy={p.busy} disabled={!saveable || p.busy}>
              {t('common.save')}
            </Button>
          </ButtonRow>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * GitHub (docs/design.md §81): a bot's row "…" → GitHub…. The four kinds and the repositories are the owner's edits and live in this dialog once read:
 * what the server has is read every 5 seconds; a field the owner has not changed follows it. Save needs a change. Opening and closing tell the server the setting was seen (the row's warning).
 * Save sends the whole setting and closes; a bot that is gone (404) closes it.
 */
export function GithubDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const read = useBotGithub(bot.id);
  const repos = useRepos();
  const save = useSaveBotGithub(bot.id);
  // What the owner changed, field by field: the rest of the form follows what the server has (a cached read from an earlier opening is replaced by the fresh one),
  // and a field put back follows it again.
  const [patch, setPatch] = useState<Partial<GithubForm>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const data: BotGithub | undefined = read.data;
  const base = data === undefined ? undefined : formOfGithub(data);
  const form = base === undefined ? undefined : { ...base, ...patch };
  const changed = form !== undefined && base !== undefined && githubEdited(form, base);
  // The row's warning goes when the owner has seen the setting, as it does for Schedules (the same call).
  const seen = useMarkSchedulesSeen(bot.id);
  const markSeen = seen.mutate;
  useEffect(() => {
    markSeen();
    // Once, when opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function close() {
    markSeen();
    onClose();
  }
  const registered = (repos.data ?? []).map((r) => r.id);

  // A bot gone for good (deleted in another window): the dialog has nothing to edit.
  const gone = read.isError && isBotGone(read.error);
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  function submit() {
    if (form === undefined || !changed || (form.scope === 'selected' && repos.data === undefined) || !canSaveGithub(form, registered)) return;
    setSaveError(null);
    save.mutate(githubBodyOf(form, registered), {
      onSuccess: close,
      onError: (err) => {
        if (isBotGone(err)) return onClose();
        setSaveError(botErrorText(err, t));
      },
    });
  }

  const loadError = read.isError && data === undefined && !isBotGone(read.error) ? t('github.loadFailed', { message: read.error instanceof Error ? read.error.message : '' }) : null;
  return (
    <GithubDialogView
      botName={bot.name}
      form={form}
      onForm={(f) => {
        if (base !== undefined) setPatch(githubPatchOf(f, base));
        setSaveError(null);
      }}
      repos={repos.data}
      loadError={loadError}
      reposError={repos.isError && repos.data === undefined}
      edited={changed}
      checkedAt={data?.checked_at ?? null}
      error={data?.error ?? null}
      saveError={saveError}
      busy={save.isPending}
      onSave={submit}
      onClose={close}
    />
  );
}
