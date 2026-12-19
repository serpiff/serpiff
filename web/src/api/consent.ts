// `GET` / `POST` / `DELETE /api/consent` (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」).

import { queryOptions } from '@tanstack/react-query';

import { notifyConsentChanged } from '../lib/consentSync';
import { ApiError, apiDelete, apiGet, apiPost } from './client';

/** One recorded agreement. */
export interface ConsentRecord {
  eula_version: number;
  privacy_version: number;
  accepted_at: string;
}

export interface ConsentStatus {
  /** There is no agreement to the current versions. */
  required: boolean;
  eula_version: number;
  privacy_version: number;
  /** The last record (so a screen can say which document changed), or `null` on a first run. */
  accepted: ConsentRecord | null;
}

export const consentKey = ['consent'] as const;

export function consentQueryOptions() {
  return queryOptions({
    queryKey: consentKey,
    queryFn: ({ signal }) => apiGet<ConsentStatus>('/api/consent', signal),
    retry: false,
    // Read once at startup; a change comes from this screen or from a `consent_required`.
    staleTime: Infinity,
  });
}

/** Tells the other windows once the server has recorded the change (docs/design.md §89). */
function changed(status: ConsentStatus): ConsentStatus {
  notifyConsentChanged();
  return status;
}

/** `POST /api/consent` with the versions the screen showed. */
export function postConsent(versions: { eula_version: number; privacy_version: number }): Promise<ConsentStatus> {
  return apiPost<ConsentStatus>('/api/consent', versions).then(changed);
}

/** `DELETE /api/consent`: withdraws the recorded agreement (the user declined after agreeing); answers like `GET` (`required: true`). */
export function withdrawConsent(): Promise<ConsentStatus> {
  return apiDelete<ConsentStatus>('/api/consent').then(changed);
}

/** The server refused because the agreements are not accepted (`403 consent_required`). */
export function isConsentRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === 'consent_required';
}

/** `POST /api/consent` answered that the versions shown are no longer the current ones. */
export function isStaleVersion(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === 'stale_version';
}
