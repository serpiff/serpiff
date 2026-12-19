import type { ComponentProps } from 'react';

import { Button } from '../Button/Button';

type Props = Omit<ComponentProps<'button'>, 'className' | 'type'> & {
  /** `primary`: the way on (green); `back`: `戻る` (muted secondary); `plain`: everything else. */
  kind?: 'primary' | 'back' | 'plain';
};

/** A button along the bottom edge of a first-run screen: a large `Button` (docs/design.md §46). */
export function OnboardingButton({ kind = 'plain', ...rest }: Props) {
  return kind === 'primary' ? (
    <Button variant="primary" tone="ok" size="lg" {...rest} />
  ) : (
    <Button tone={kind === 'back' ? 'muted' : 'neutral'} size="lg" {...rest} />
  );
}
