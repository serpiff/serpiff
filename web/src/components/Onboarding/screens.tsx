// The five screens of the first-run guide (docs/design.md §22 「初回起動の案内」 「流れ」). They only
// draw: `Onboarding` owns the flow and the requests. Texts come from the dictionary (docs/design.md §44).

import type { ConsentStatus } from '../../api/consent';
import type { SetupInfo } from '../../api/types';
import { useT } from '../../i18n';
import { ConsentForm } from '../ConsentGate/ConsentForm';
import { useAgreementBoxes } from '../ConsentGate/useAgreementBoxes';
import { ButtonRow } from '../Button/ButtonRow';
import { LanguageServerList } from '../Setup/LanguageServerList';
import { RequiredCommandList } from '../Setup/RequiredCommandList';
import { Bubble } from './Bubble';
import { OnboardingButton } from './OnboardingButton';
import { OnboardingShell } from './OnboardingShell';
import styles from './Onboarding.module.css';

export function WelcomeScreen({ onStart }: { onStart: () => void }) {
  const t = useT();
  return (
    <OnboardingShell
      step={1}
      large
      footer={
        <ButtonRow>
          <OnboardingButton kind="primary" onClick={onStart}>
            {t('onboarding.welcome.start')}
          </OnboardingButton>
        </ButtonRow>
      }
    >
      <Bubble large>
        <h1 className={styles.heading}>{t('onboarding.welcome.title')}</h1>
        <p className={styles.text}>{t('onboarding.welcome.text')}</p>
      </Bubble>
    </OnboardingShell>
  );
}

interface ConsentStepProps {
  status: ConsentStatus;
  /** The agreement to the current versions is already recorded (③ and later were reached, then `戻る`): both boxes start on and `同意して次へ` records nothing again. */
  recorded: boolean;
  busy: boolean;
  error: string | null;
  stale: boolean;
  declined: boolean;
  outdated: boolean;
  onReload: () => void;
  onBack: () => void;
  /** Gets the pressed button, which the quit question returns the focus to. */
  onDecline: (trigger: HTMLElement) => void;
  onNext: () => void;
}

export function ConsentStepScreen({
  status,
  recorded,
  busy,
  error,
  stale,
  declined,
  outdated,
  onReload,
  onBack,
  onDecline,
  onNext,
}: ConsentStepProps) {
  const t = useT();
  const boxes = useAgreementBoxes(recorded);
  return (
    <OnboardingShell
      step={2}
      footer={
        <ButtonRow
          start={
            <OnboardingButton kind="back" disabled={busy} onClick={onBack}>
              {t('onboarding.back')}
            </OnboardingButton>
          }
        >
          <OnboardingButton
            disabled={busy}
            onClick={(e) => {
              boxes.clear();
              onDecline(e.currentTarget);
            }}
          >
            {t('consent.decline')}
          </OnboardingButton>
          <OnboardingButton kind="primary" disabled={!boxes.both || busy || outdated} onClick={onNext}>
            {t('onboarding.consent.next')}
          </OnboardingButton>
        </ButtonRow>
      }
    >
      <Bubble>
        <p className={styles.text}>{t('onboarding.consent.text')}</p>
      </Bubble>
      <div className={styles.content}>
        <ConsentForm
          status={status}
          boxes={boxes}
          stale={stale}
          error={error}
          declined={declined}
          outdated={outdated}
          onReload={onReload}
        />
      </div>
    </OnboardingShell>
  );
}

interface SetupStepProps {
  /** `GET /api/setup`; `undefined` until the first probe answers (or when it failed). */
  info: SetupInfo | undefined;
  checking: boolean;
  onRecheck: () => void;
  onBack: () => void;
  onNext: () => void;
}

function SetupMessage({ checking }: { checking: boolean }) {
  const t = useT();
  return <p className={styles.notice}>{checking ? t('setup.checking') : t('onboarding.checkFailed')}</p>;
}

function SetupFooter({ checking, onRecheck, onBack, onNext, canGoOn }: Omit<SetupStepProps, 'info'> & { canGoOn: boolean }) {
  const t = useT();
  return (
    <ButtonRow
      start={
        <OnboardingButton kind="back" onClick={onBack}>
          {t('onboarding.back')}
        </OnboardingButton>
      }
    >
      <OnboardingButton disabled={checking} onClick={onRecheck}>
        {t('setup.recheck')}
      </OnboardingButton>
      <OnboardingButton kind="primary" disabled={!canGoOn} onClick={onNext}>
        {t('onboarding.next')}
      </OnboardingButton>
    </ButtonRow>
  );
}

/** ③: `git` and `gh`. `次へ` waits for both to be OK (`ready`). */
export function RequiredStepScreen(props: SetupStepProps) {
  const t = useT();
  const { info, checking } = props;
  return (
    <OnboardingShell step={3} footer={<SetupFooter {...props} canGoOn={info?.ready === true} />}>
      <Bubble>
        <p className={styles.text}>{t('onboarding.required.text')}</p>
      </Bubble>
      <div className={styles.content}>
        {info ? <RequiredCommandList info={info} /> : <SetupMessage checking={checking} />}
      </div>
    </OnboardingShell>
  );
}

/** ④: the language servers, all optional, so `次へ` is always there (not installing one is skipping it). */
export function LanguagesStepScreen(props: SetupStepProps) {
  const t = useT();
  const { info, checking } = props;
  return (
    <OnboardingShell step={4} footer={<SetupFooter {...props} canGoOn />}>
      <Bubble>
        <p className={styles.text}>{t('onboarding.languages.text')}</p>
      </Bubble>
      <div className={`${styles.content} ${styles.contentScroll}`}>
        {info ? <LanguageServerList info={info} /> : <SetupMessage checking={checking} />}
      </div>
    </OnboardingShell>
  );
}

interface StartProps {
  busy: boolean;
  error: string | null;
  onBack: () => void;
  onStart: () => void;
}

/** ⑤: the end, with the confetti. Opening it again (mounting it) rains again. */
export function StartScreen({ busy, error, onBack, onStart }: StartProps) {
  const t = useT();
  return (
    <OnboardingShell
      step={5}
      large
      confetti
      footer={
        <ButtonRow
          start={
            <>
              <OnboardingButton kind="back" onClick={onBack}>
                {t('onboarding.back')}
              </OnboardingButton>
              {error !== null && (
                <span className={styles.footerMessage} role="alert">
                  {error}
                </span>
              )}
            </>
          }
        >
          <OnboardingButton kind="primary" disabled={busy} onClick={onStart}>
            {t('onboarding.done.start')}
          </OnboardingButton>
        </ButtonRow>
      }
    >
      <Bubble large>
        <h1 className={styles.heading}>{t('onboarding.done.title')}</h1>
        <p className={styles.text}>{t('onboarding.done.text')}</p>
      </Bubble>
    </OnboardingShell>
  );
}
