// The model Question was last asked with (Opus by default), kept in
// `localStorage` (Issue #774, docs/design.md §41 "プロンプト") — the same
// best-effort shape as `lib/suggestionPrefs.ts`: a missing key, an invalid
// value or an unavailable `localStorage` all read as the default, and a write
// failure is swallowed. The editor's Ask and every card's follow-up share one
// choice, so the current value lives in a tiny module-level store the hook
// subscribes to.

import { useSyncExternalStore } from 'react';

import type { SuggestionModel } from '../api/types';
import { subscribeStorageKeys } from './storageSync';
import { isSuggestionModel } from './suggestions';

export const QUESTION_MODEL_KEY = 'serpiff-question-model';

export const DEFAULT_QUESTION_MODEL: SuggestionModel = 'opus';

/** Reads the stored model; anything unusable reads as the default. */
export function loadQuestionModel(): SuggestionModel {
  try {
    const raw = localStorage.getItem(QUESTION_MODEL_KEY);
    return isSuggestionModel(raw) ? raw : DEFAULT_QUESTION_MODEL;
  } catch {
    return DEFAULT_QUESTION_MODEL;
  }
}

/** Best-effort write of the model; never throws. */
export function saveQuestionModel(model: SuggestionModel): void {
  try {
    localStorage.setItem(QUESTION_MODEL_KEY, model);
  } catch {
    // Best-effort persistence only.
  }
}

let current: SuggestionModel | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): SuggestionModel {
  if (current === null) current = loadQuestionModel();
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Chooses the model for every Ask from now on, and remembers it. */
export function setQuestionModel(model: SuggestionModel): void {
  current = model;
  saveQuestionModel(model);
  for (const listener of listeners) listener();
}

/** Forgets the in-memory choice so the next read goes to `localStorage`
 * again (another window's write, §89; tests). */
export function forgetQuestionModel(): void {
  current = null;
  for (const listener of listeners) listener();
}

// Another window's choice (§89): forgotten here, so the next read takes it from localStorage.
subscribeStorageKeys([QUESTION_MODEL_KEY], forgetQuestionModel);

/** The chosen model and its setter. */
export function useQuestionModel(): [SuggestionModel, (model: SuggestionModel) => void] {
  const model = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_QUESTION_MODEL);
  return [model, setQuestionModel];
}
