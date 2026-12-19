// @vitest-environment happy-dom
//
// The model Question was last asked with (Issue #774, docs/design.md §41
// "プロンプト"): Opus by default, the last choice kept in `localStorage`, an
// invalid value or an unusable `localStorage` reading as the default.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_QUESTION_MODEL,
  forgetQuestionModel,
  loadQuestionModel,
  QUESTION_MODEL_KEY,
  saveQuestionModel,
  setQuestionModel,
} from './questionPrefs';

beforeEach(() => {
  localStorage.clear();
  forgetQuestionModel();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('question model preference', () => {
  it('defaults to Opus', () => {
    expect(DEFAULT_QUESTION_MODEL).toBe('opus');
    expect(loadQuestionModel()).toBe('opus');
  });

  it('reads back what was saved', () => {
    saveQuestionModel('sonnet');
    expect(localStorage.getItem(QUESTION_MODEL_KEY)).toBe('sonnet');
    expect(loadQuestionModel()).toBe('sonnet');
  });

  it('reads an invalid stored value as the default', () => {
    localStorage.setItem(QUESTION_MODEL_KEY, 'gpt');
    expect(loadQuestionModel()).toBe('opus');
  });

  it('survives a localStorage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadQuestionModel()).toBe('opus');
    expect(() => saveQuestionModel('sonnet')).not.toThrow();
    expect(() => setQuestionModel('sonnet')).not.toThrow();
  });
});
