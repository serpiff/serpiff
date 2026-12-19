// AskUserQuestion in the chat state (docs/design.md §87): which requests become questions, how the
// answer strings are made, and how a question is answered, cancelled and replayed.

import { describe, expect, it } from 'vitest';

import {
  type ChatQuestion,
  chatReducer,
  type ChatState,
  EMPTY_DRAFT,
  hasPendingPermission,
  initialChatState,
  isQuestionAnswered,
  parseQuestions,
  pendingQuestion,
  questionAnswer,
  type ServerEvent,
} from './claudeChat';

const opt = (label: string) => ({ label, description: `about ${label}` });
const single: ChatQuestion = { question: 'Which fruit?', header: 'Fruit', options: [opt('Apple'), opt('Banana'), opt('Cherry')], multiSelect: false };
const multi: ChatQuestion = { ...single, question: 'Which fruits?', multiSelect: true };
const input = (questions: unknown[] = [single]) => ({ questions });

const request = (id: string, tool = 'AskUserQuestion', inp: unknown = input()): ServerEvent => ({
  type: 'permission_request',
  request_id: id,
  tool_name: tool,
  tool_use_id: `t-${id}`,
  description: '',
  input: inp,
  always_mode: null,
});
const run = (events: ServerEvent[], from: ChatState = initialChatState()) =>
  events.reduce<ChatState>((s, event) => chatReducer(s, { type: 'server', event }), from);

describe('parseQuestions', () => {
  it('reads the questions', () => {
    expect(parseQuestions(input([single, multi]))).toEqual([single, multi]);
  });
  it('fills in what is missing: header, description, multiSelect', () => {
    expect(parseQuestions({ questions: [{ question: 'Q?', options: [{ label: 'a' }] }] })).toEqual([
      { question: 'Q?', header: '', options: [{ label: 'a', description: '' }], multiSelect: false },
    ]);
  });
  it.each([
    ['not an object', 'x'],
    ['no questions', {}],
    ['an empty list', { questions: [] }],
    ['a question without text', { questions: [{ options: [] }] }],
    ['options not a list', { questions: [{ question: 'Q?', options: 'a' }] }],
    ['an option without a label', { questions: [{ question: 'Q?', options: [{ description: 'd' }] }] }],
    ['the same text twice', input([single, single])],
  ])('does not read %s', (_name, value) => {
    expect(parseQuestions(value)).toBeNull();
  });
});

describe('the answer', () => {
  it('a single choice is answered by one option, or by the Other text', () => {
    expect(isQuestionAnswered(single, EMPTY_DRAFT)).toBe(false);
    expect(isQuestionAnswered(single, { ...EMPTY_DRAFT, picked: [1] })).toBe(true);
    expect(isQuestionAnswered(single, { picked: [], other: true, otherText: '   ' })).toBe(false);
    expect(isQuestionAnswered(single, { picked: [], other: true, otherText: ' Green ' })).toBe(true);
    expect(questionAnswer(single, { ...EMPTY_DRAFT, picked: [1] })).toBe('Banana');
    expect(questionAnswer(single, { picked: [], other: true, otherText: ' Green, please ' })).toBe('Green, please');
  });
  it('a multiple choice needs one or more, and joins them in the order of the options', () => {
    expect(isQuestionAnswered(multi, EMPTY_DRAFT)).toBe(false);
    expect(isQuestionAnswered(multi, { ...EMPTY_DRAFT, picked: [2] })).toBe(true);
    expect(questionAnswer(multi, { ...EMPTY_DRAFT, picked: [2, 0] })).toBe('Apple, Cherry');
  });
  it('a multiple choice puts the Other text after the labels, and an Other with no text counts for nothing', () => {
    expect(questionAnswer(multi, { picked: [2, 0], other: true, otherText: 'Green' })).toBe('Apple, Cherry, Green');
    expect(questionAnswer(multi, { picked: [1], other: true, otherText: '  ' })).toBe('Banana');
    expect(isQuestionAnswered(multi, { picked: [], other: true, otherText: ' ' })).toBe(false);
    expect(isQuestionAnswered(multi, { picked: [], other: true, otherText: 'Green' })).toBe(true);
  });
});

describe('the item', () => {
  it('a readable AskUserQuestion becomes a question; an unreadable one, another tool, stays a permission card', () => {
    const s = run([request('r1'), request('r2', 'AskUserQuestion', { questions: 'no' }), request('r3', 'Bash', input())]);
    expect(s.items.map((i) => i.kind)).toEqual(['question', 'permission', 'permission']);
    expect(s.items[0]).toMatchObject({ requestId: 'r1', status: 'pending', answers: null, questions: [single] });
  });
  it('waits like a permission request, the first one waiting is the one shown', () => {
    const s = run([request('r1'), request('r2')]);
    expect(hasPendingPermission(s)).toBe(true);
    expect(pendingQuestion(s)?.requestId).toBe('r1');
    const next = run([{ type: 'permission_answered', request_id: 'r1', answer: 'denied' }], s);
    expect(pendingQuestion(next)?.requestId).toBe('r2');
  });
  it('an answer with answers is kept on the item (a replay too); a decline has none', () => {
    const answered = run([request('r1'), { type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Banana' } }]);
    expect(answered.items[0]).toMatchObject({ kind: 'question', status: 'allowed', answers: { 'Which fruit?': 'Banana' } });
    expect(hasPendingPermission(answered)).toBe(false);
    const declined = run([request('r1'), { type: 'permission_answered', request_id: 'r1', answer: 'denied' }]);
    expect(declined.items[0]).toMatchObject({ status: 'denied', answers: null });
  });
  it('a question that is cancelled, or left when the turn ends, is cancelled', () => {
    expect(run([request('r1'), { type: 'permission_cancelled', request_id: 'r1' }]).items[0]).toMatchObject({ status: 'cancelled' });
    const ended = run([request('r1'), { type: 'result', subtype: 'success', is_error: false, duration_ms: 1, cost_usd: null, message: null }]);
    expect(ended.items[0]).toMatchObject({ status: 'cancelled' });
  });
  it('is sending after the answers are written, and a refused invalid_request puts the message on it, not in the error', () => {
    const sent = chatReducer(run([request('r1')]), { type: 'questionSent', requestId: 'r1' });
    expect(sent.items[0]).toMatchObject({ sending: true, refused: null });
    const refused = chatReducer(sent, { type: 'server', event: { type: 'error', status: 400, code: 'invalid_request', message: 'too long' } });
    expect(refused.items[0]).toMatchObject({ status: 'pending', sending: false, refused: 'too long' });
    expect(refused.error).toBeNull();
    // Not waiting for an answer: an invalid_request is an ordinary error.
    const other = chatReducer(run([request('r1')]), { type: 'server', event: { type: 'error', status: 400, code: 'invalid_request', message: 'x' } });
    expect(other.error).toMatchObject({ code: 'invalid_request' });
    // Another error does not release it.
    const control = chatReducer(sent, { type: 'server', event: { type: 'error', status: 409, code: 'control_failed', message: 'x' } });
    expect(control.items[0]).toMatchObject({ sending: true });
    expect(control.error).toMatchObject({ code: 'control_failed' });
    // The answer of the server ends it.
    const done = chatReducer(refused, { type: 'server', event: { type: 'permission_answered', request_id: 'r1', answer: 'denied' } });
    expect(done.items[0]).toMatchObject({ sending: false, refused: null });
  });
  it('the local answered action does not touch a question: it waits for the server', () => {
    const s = run([request('r1')]);
    const after = chatReducer(s, { type: 'answered', requestId: 'r1', allow: true, always: false });
    expect(after.items[0]).toMatchObject({ status: 'pending' });
  });
});
