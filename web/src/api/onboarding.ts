// `GET` / `POST /api/onboarding` (docs/design.md §22 「初回起動の案内」). Both are outside the consent gate
// (the first screens run before the agreement), so they work while `/api/*` otherwise answers `consent_required`.

import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { can } from '../lib/capabilities';
import { notifyConsentChanged } from '../lib/consentSync';
import { useAppStore } from '../store';
import { apiGet, apiPost } from './client';

/** Which screen a first run resumes at: `welcome` (①) or `setup` (③; web goes on to ④ when `ready`). */
export type OnboardingStep = 'welcome' | 'setup';

export interface OnboardingStatus {
  /** The first-run guide has not been finished (and this is a new user, not one from before it existed). */
  required: boolean;
  step: OnboardingStep;
}

export const onboardingKey = ['onboarding'] as const;

export function onboardingQueryOptions() {
  return queryOptions({
    queryKey: onboardingKey,
    // A phone has no first-run guide (docs/design.md §91): the route is not served to it, and the gate must not wait for it.
    queryFn: ({ signal }) => (!can('onboarding', useAppStore.getState()) ? Promise.resolve<OnboardingStatus>({ required: false, step: 'welcome' }) : apiGet<OnboardingStatus>('/api/onboarding', signal)),
    retry: false,
    // Read once at startup; it changes only when this guide finishes.
    staleTime: Infinity,
  });
}

export function useOnboarding() {
  return useQuery(onboardingQueryOptions());
}

/** `POST /api/onboarding` (no body): records that the guide was finished and answers the new state. */
export function postOnboarding(): Promise<OnboardingStatus> {
  return apiPost<OnboardingStatus>('/api/onboarding').then((status) => {
    notifyConsentChanged();
    return status;
  });
}

/** The `はじめる` on the last screen: records the end, then the cached state says the guide is over. */
export function useCompleteOnboarding() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: postOnboarding,
    onSuccess: (status) => {
      qc.setQueryData(onboardingKey, status);
    },
  });
}
