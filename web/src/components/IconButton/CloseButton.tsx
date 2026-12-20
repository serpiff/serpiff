import { useT } from '../../i18n';
import { CloseIcon } from '../Icons/CloseIcon';
import { IconButton } from './IconButton';
import type { IconButtonProps, IconButtonSize } from './IconButton';

const ICON_SIZE: Record<IconButtonSize, number> = { 16: 8, 20: 10, 22: 10, 24: 11 };

/** `Omit` that keeps the `pressed` / `stateInIcon` union apart. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type CloseButtonProps = DistributiveOmit<IconButtonProps, 'label' | 'children'> & {
  /** Defaults to `common.close`. */
  label?: string;
};

/** The shared ✕ button (docs/design.md §51): an `IconButton` with a fixed `CloseIcon`. */
export function CloseButton({ label, size = 22, ...rest }: CloseButtonProps) {
  const t = useT();
  return (
    <IconButton {...rest} size={size} label={label ?? t('common.close')}>
      <CloseIcon size={ICON_SIZE[size]} />
    </IconButton>
  );
}
