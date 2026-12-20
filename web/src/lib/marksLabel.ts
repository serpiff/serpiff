import type { useT } from '../i18n';

/** A folded heading's mark label with the counts (`2 waiting for permission, 1 finished`); a Claude at work is counted too. */
export function marksLabel(counts: { permission: number; done: number; busy: number }, t: ReturnType<typeof useT>): string {
  const parts: string[] = [];
  if (counts.permission > 0) parts.push(t('develop.group.permission', { n: counts.permission }));
  if (counts.done > 0) parts.push(t('develop.group.done', { n: counts.done }));
  if (counts.busy > 0) parts.push(t('develop.group.busy', { n: counts.busy }));
  return parts.join(t('develop.group.sep'));
}
