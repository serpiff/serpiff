import { useKeepAwake, useSetKeepAwake } from '../../api/queries';
import { useT } from '../../i18n';
import { CoffeeIcon } from '../Icons/CoffeeIcon';
import { IconButton } from '../IconButton/IconButton';
import styles from './KeepAwakeToggle.module.css';

/**
 * The "keep the Mac awake" button of the Develop footer and Review's footers (docs/design.md §86 「画面」, Issue #1398). Pressed while the server
 * holds `caffeinate`. A press sends `PUT` and shows what came back (no optimistic update); a press while the request is in
 * flight is ignored. When the `PUT` fails the value is read again, and while that is off the tooltip says so (an on read from another window clears it).
 */
export function KeepAwakeToggle() {
  const t = useT();
  const query = useKeepAwake();
  const set = useSetKeepAwake();
  const on = query.data?.on ?? false;
  // The error is only for a failed "on": a failed "off" read back as off did what was asked (a lost answer).
  const title = set.isError && set.variables === true && !on ? t('keepAwake.error') : on ? t('keepAwake.on') : t('keepAwake.off');
  return (
    <IconButton
      size={20}
      className={styles.toggle}
      onClick={() => {
        if (set.isPending) return;
        set.mutate(!on);
      }}
      pressed={on}
      label={t('keepAwake.label')}
      title={title}
    >
      <CoffeeIcon size={14} steam={on} />
    </IconButton>
  );
}
