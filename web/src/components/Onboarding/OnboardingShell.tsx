import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import { Confetti } from './Confetti';
import styles from './Onboarding.module.css';

export const ONBOARDING_STEPS = 5;
export const BUBBLE_ID = 'onboarding-bubble';

/** The five dots (docs/design.md §22 「初回起動の案内」): the done steps and the current one in the accent colour. */
function Steps({ step }: { step: number }) {
  const t = useT();
  return (
    <div className={styles.steps} role="img" aria-label={t('onboarding.step', { step, total: ONBOARDING_STEPS })}>
      {Array.from({ length: ONBOARDING_STEPS }, (_, i) => (
        <span key={i} className={i < step ? `${styles.dot} ${styles.dotDone}` : styles.dot} />
      ))}
    </div>
  );
}

interface Props {
  /** 1 to 5: ① ようこそ, ② 同意, ③ 必須のコマンド, ④ 言語サーバー, ⑤ 使い始め. A skipped ③ or ④ is still done. */
  step: number;
  /** ① and ⑤: the big icon and bubble in the middle of the window, and a roomier footer. */
  large?: boolean;
  /** ⑤: the confetti behind the parts. */
  confetti?: boolean;
  /** The buttons along the bottom edge. */
  footer: ReactNode;
  /** The dialog's name when no bubble labels it (the wait for `GET /api/setup`). */
  label?: string;
  children: ReactNode;
}

/**
 * One screen of the first-run guide: covers the window and cannot be closed (no Esc, no backdrop
 * click), the five dots on top, the screen's parts, the buttons along the bottom edge. The parts
 * and the footer sit above the confetti; the footer's ground is opaque.
 */
export function OnboardingShell({ step, large = false, confetti = false, footer, label, children }: Props) {
  return (
    <div
      className={styles.screen}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      aria-labelledby={label === undefined ? BUBBLE_ID : undefined}
    >
      {confetti && <Confetti />}
      <Steps step={step} />
      <div className={large ? `${styles.main} ${styles.mainCenter}` : styles.main}>{children}</div>
      {footer !== null && <div className={large ? `${styles.footer} ${styles.footerLarge}` : styles.footer}>{footer}</div>}
    </div>
  );
}
