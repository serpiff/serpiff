// Keeps the consent state in step between windows and tabs (docs/design.md §89 「1 つのウィンドウにだけ出すもの」):
// a successful `POST` / `DELETE /api/consent` or `POST /api/onboarding` writes a value that differs every time here
// (the same value would raise no event), and the others hear it as a `storage` event.

// The `serpiff-` prefix puts this key into the localStorage that §64 (`appLocalStorageSync`) saves and restores. Harmless:
// a restore raises no `storage` event, and the value is only a signal.
export const CONSENT_CHANGED_KEY = 'serpiff-consent-changed';

/** Tells the other windows (tabs) that the consent or the first-run guide changed. A failure to write is ignored: they
 * learn it from `consent_required` as before. */
export function notifyConsentChanged(): void {
  try {
    localStorage.setItem(CONSENT_CHANGED_KEY, `${Date.now()}-${Math.random()}`);
  } catch {
    // Storage blocked: nothing to do.
  }
}
