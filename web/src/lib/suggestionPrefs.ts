// The Suggestions run dialog's last choice (preset, model, custom text, skip option),
// kept in `localStorage` (Issue #347, docs/design.md §24 "プロンプト") — the
// same standalone, best-effort shape as `lib/lspDismissed.ts`: a missing
// key, malformed JSON, an invalid value or an unavailable `localStorage` all
// read as the default, and a write failure is swallowed. The default preset
// follows the UI language (`defaultPreset`, docs/design.md §24 "既定のプリセット");
// a valid stored preset wins whatever the language.

import type { Lang } from '../i18n';
import {
  DEFAULT_RUN_PREFERENCES,
  defaultPreset,
  isSuggestionModel,
  isSuggestionPreset,
  type RunPreferences,
} from './suggestions';

export const RUN_PREFERENCES_KEY = 'serpiff-suggestion-run';

/** Reads the stored choice; every field falls back to its default on its own
 * (the preset's default depends on `lang`). */
export function loadRunPreferences(lang: Lang): RunPreferences {
  const fallback: RunPreferences = { ...DEFAULT_RUN_PREFERENCES, preset: defaultPreset(lang) };
  try {
    const raw = localStorage.getItem(RUN_PREFERENCES_KEY);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    const p = parsed as Record<string, unknown>;
    return {
      preset: isSuggestionPreset(p.preset) ? p.preset : fallback.preset,
      model: isSuggestionModel(p.model) ? p.model : DEFAULT_RUN_PREFERENCES.model,
      customPrompt: typeof p.customPrompt === 'string' ? p.customPrompt : DEFAULT_RUN_PREFERENCES.customPrompt,
      skipUnreviewed:
        typeof p.skipUnreviewed === 'boolean' ? p.skipUnreviewed : DEFAULT_RUN_PREFERENCES.skipUnreviewed,
    };
  } catch {
    return fallback;
  }
}

/** Best-effort write of the choice; never throws. */
export function saveRunPreferences(prefs: RunPreferences): void {
  try {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify(prefs));
  } catch {
    // Best-effort persistence only.
  }
}
