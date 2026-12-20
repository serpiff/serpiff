import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import type { ConsentStatus } from '../../api/consent';
import type { SetupInfo } from '../../api/types';
import { useCompleteOnboarding } from '../../api/onboarding';
import type { OnboardingStatus } from '../../api/onboarding';
import { ApiError } from '../../api/client';
import { useT } from '../../i18n';
import { setupQueryOptions, useRecheckLanguageServers, useSetup } from '../../api/queries';
import { allLanguageServersOk } from '../Setup/languageServers';
import {
  ConsentStepScreen,
  LanguagesStepScreen,
  RequiredStepScreen,
  StartScreen,
  WelcomeScreen,
} from './screens';
import { OnboardingShell } from './OnboardingShell';
import styles from './Onboarding.module.css';

type Screen = 'welcome' | 'consent' | 'resolving' | 'setup' | 'languages' | 'start';

/** What `ConsentGate` owns of the agreement, handed to ② so the screen and the stand-alone consent screen record it the same way. */
export interface ConsentControls {
  /** Bumped when the documents changed under the screen, so both boxes start cleared again. */
  round: number;
  busy: boolean;
  error: string | null;
  stale: boolean;
  declined: boolean;
  /** The agreement became `required` by this screen's own `同意しない` (its boxes are cleared already). */
  withdrawn: boolean;
  outdated: boolean;
  onReload: () => void;
  /** Forget the last failure, stale answer and decline (`戻る` leaves ② with none of them on show). */
  onClearMessages: () => void;
  /** `POST /api/consent`; `onDone` runs after it was recorded. */
  onAccept: (onDone: () => void) => void;
  onDecline: (trigger: HTMLElement) => void;
}

interface Props {
  onboarding: OnboardingStatus;
  consent: ConsentStatus;
  controls: ConsentControls;
}

interface SetupStepProps {
  onBack: () => void;
  onNext: () => void;
}

// ③ and ④ read `GET /api/setup` (behind the agreement), so they are where it is asked for, not `Onboarding` itself.
function RequiredStep({ onNext, ...props }: { onBack: () => void; onNext: (info: SetupInfo | undefined) => void }) {
  const setup = useSetup();
  return (
    <RequiredStepScreen
      info={setup.data}
      checking={setup.isFetching}
      onRecheck={() => void setup.refetch()}
      // The answer ③ shows (it was just checked), so ④ can be left out without asking again.
      onNext={() => onNext(setup.data)}
      {...props}
    />
  );
}

function LanguagesStep(props: SetupStepProps) {
  const setup = useSetup();
  const recheckLanguageServers = useRecheckLanguageServers();
  return (
    <LanguagesStepScreen
      info={setup.data}
      checking={setup.isFetching}
      // Like the Setup dialog's Re-check: a language that is OK now is retried too. `useRecheckLanguageServers`
      // refetches `setup` itself (so `checking` above still follows it).
      onRecheck={() => void recheckLanguageServers()}
      {...props}
    />
  );
}

/**
 * The first-run guide (docs/design.md §22 「初回起動の案内」), drawn by `ConsentGate` while
 * `GET /api/onboarding` says it is `required`, so `App` is not mounted until it ends (⑤ `はじめる`).
 * ① ようこそ → ② 同意 → ③ 必須のコマンド → ④ 言語サーバー → ⑤ 使い始め.
 *
 * - A guide cut short resumes from `onboarding.step`: `welcome` at ①, otherwise after the
 *   agreement (②, if the versions moved since).
 * - ② is left out when there is nothing to agree to (a build before the release asks for no
 *   agreement: `required` false and no record). When the agreement is already recorded (back from
 *   ③ and later, or a resumed guide) the boxes start on and nothing is recorded again, until `同意しない` withdraws it
 *   (`controls.withdrawn`: the agreement turns `required` under the screen, which is then not rebuilt,
 *   so the button just pressed keeps the focus).
 * - ③ is left out when `git` and `gh` are OK already (`GET /api/setup` is read fresh on the way
 *   from ② and when resuming); the dots still count it as done.
 * - ④ is left out when every language server is OK too (decided from the same answer, or from the
 *   one ③ shows on `次へ`); the dots count it as done. `戻る` applies the same rules to the latest answer
 *   in hand (a screen that is done is not come back to; no answer in hand: no skip).
 * - A request answered `consent_required` meanwhile (`ConsentGate` marks the agreement `required`
 *   again) puts ② back whatever screen this was.
 */
export function Onboarding({ onboarding, consent, controls }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const complete = useCompleteOnboarding();
  const hasAgreementStep = consent.required || consent.accepted !== null;
  const [screen, setScreen] = useState<Screen>(
    onboarding.step === 'welcome' ? 'welcome' : consent.required ? 'consent' : 'resolving',
  );
  // The agreement became `required` again while the guide was open: the boxes start cleared
  // (derived during render, so the screen is built anew only then, not when the agreement is recorded).
  // Not when it is our own `同意しない` that withdrew it (`withdrawn`): those boxes are cleared already,
  // and building ② anew would unmount the button just pressed and drop the focus.
  const [wasRequired, setWasRequired] = useState(consent.required);
  const [reopened, setReopened] = useState(0);
  if (wasRequired !== consent.required) {
    setWasRequired(consent.required);
    if (consent.required && !controls.withdrawn) setReopened((n) => n + 1);
  }
  // `戻る` applies the skip rules of `次へ` to the latest `GET /api/setup` in hand (③ and ④ keep it fresh with
  // `再チェック`), not to a memory of what was shown: a screen that is done is not come back to. Nothing in hand: no skip.
  const latestSetup = () => qc.getQueryData<SetupInfo>(setupQueryOptions().queryKey);
  const backFromLanguages = (): Screen => (latestSetup()?.ready === true ? beforeSetup : 'setup');
  const backFromStart = (): Screen => {
    const info = latestSetup();
    if (info === undefined || !allLanguageServersOk(info)) return 'languages';
    return info.ready ? beforeSetup : 'setup';
  };

  // From ② (or a resume): read `GET /api/setup` afresh; `ready` goes straight to ④, and all OK on to ⑤.
  useEffect(() => {
    if (screen !== 'resolving') return;
    let cancelled = false;
    qc.fetchQuery({ ...setupQueryOptions(), staleTime: 0 }).then(
      (info) => {
        if (cancelled) return;
        setScreen(info.ready ? (allLanguageServersOk(info) ? 'start' : 'languages') : 'setup');
      },
      () => {
        if (cancelled) return;
        setScreen('setup');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [screen, qc]);

  // The agreement went missing under a later screen: ② again (the consent gate marked it).
  const shown: Screen = consent.required && screen !== 'welcome' ? 'consent' : screen;
  const beforeSetup: Screen = hasAgreementStep ? 'consent' : 'welcome';

  switch (shown) {
    case 'welcome':
      return <WelcomeScreen onStart={() => setScreen(hasAgreementStep ? 'consent' : 'resolving')} />;
    case 'consent':
      return (
        <ConsentStepScreen
          // A new document set (or a stale answer) starts with both boxes cleared again.
          key={`${consent.eula_version}-${consent.privacy_version}-${controls.round}-${reopened}`}
          status={consent}
          recorded={!consent.required}
          busy={controls.busy}
          error={controls.error}
          stale={controls.stale}
          declined={controls.declined}
          outdated={controls.outdated}
          onReload={controls.onReload}
          onBack={() => {
            controls.onClearMessages();
            setScreen('welcome');
          }}
          onDecline={controls.onDecline}
          onNext={() => {
            if (consent.required) controls.onAccept(() => setScreen('resolving'));
            else {
              controls.onClearMessages();
              setScreen('resolving');
            }
          }}
        />
      );
    case 'resolving':
      // Between the agreement and the first look at `GET /api/setup`: ③'s dots and a line, not a blank window.
      return (
        <OnboardingShell step={3} footer={null} label={t('onboarding.checkingLabel')}>
          <div className={styles.content} aria-busy="true">
            <p className={styles.notice} role="status">
              {t('setup.checking')}
            </p>
          </div>
        </OnboardingShell>
      );
    case 'setup':
      return (
        <RequiredStep
          onBack={() => setScreen(beforeSetup)}
          onNext={(info) => {
            setScreen(info !== undefined && allLanguageServersOk(info) ? 'start' : 'languages');
          }}
        />
      );
    case 'languages':
      return (
        <LanguagesStep
          onBack={() => setScreen(backFromLanguages())}
          onNext={() => setScreen('start')}
        />
      );
    case 'start':
      return (
        <StartScreen
          busy={complete.isPending}
          error={
            complete.isError
              ? complete.error instanceof ApiError
                ? t('onboarding.error.save', { message: complete.error.message })
                : t('onboarding.error.savePlain')
              : null
          }
          onBack={() => {
            complete.reset();
            setScreen(backFromStart());
          }}
          // The cached state turns `required` off, and `ConsentGate` then draws the app.
          onStart={() => complete.mutate()}
        />
      );
  }
}
