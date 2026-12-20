// What the Chats dialogs say (docs/design.md §104): the limit of a name, the refusals of the server, what a deletion left.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import type { StandaloneChat } from '../api/types';
import {
  isStandaloneGone,
  standaloneById,
  standaloneDisplayTitle,
  standaloneErrorText,
  standaloneKeptText,
  standaloneOpenFolderErrorText,
  STANDALONE_TITLE_MAX,
  standaloneTitleProblem,
} from './standaloneChats';

const en = translator('en');
const ja = translator('ja');
const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

describe('standaloneTitleProblem', () => {
  it('counts characters after cutting the ends: 1 to 64, no control characters', () => {
    expect(standaloneTitleProblem('', en)).toBe('Enter a name.');
    expect(standaloneTitleProblem('   ', en)).toBe('Enter a name.');
    expect(standaloneTitleProblem('a', en)).toBeNull();
    expect(standaloneTitleProblem(` ${'a'.repeat(STANDALONE_TITLE_MAX)} `, en)).toBeNull();
    expect(standaloneTitleProblem('a'.repeat(STANDALONE_TITLE_MAX + 1), en)).toContain('64');
    expect(standaloneTitleProblem('あ'.repeat(64), en)).toBeNull();
    expect(standaloneTitleProblem('😀'.repeat(65), en)).not.toBeNull();
    expect(standaloneTitleProblem('a\nb', en)).toBe('The name can\'t have control characters.');
  });
});

describe('errors', () => {
  it('words invalid_chat with the server\'s message and the rest as a failure', () => {
    expect(standaloneErrorText(coded(400, 'too long', 'invalid_chat'), en)).toBe('This name can\'t be used (too long)');
    expect(standaloneErrorText(new Error('down'), en)).toBe('Couldn\'t rename the chat (down)');
  });

  it('knows a chat that is gone from 404 no_such_chat only', () => {
    expect(isStandaloneGone(coded(404, 'x', 'no_such_chat'))).toBe(true);
    expect(isStandaloneGone(coded(404, 'x', 'no_such_bot'))).toBe(false);
    expect(isStandaloneGone(new Error('x'))).toBe(false);
  });

  it('words open-folder failing', () => {
    expect(standaloneOpenFolderErrorText(coded(409, 'x', 'chat_folder_missing'), en)).toContain('folder is missing');
    expect(standaloneOpenFolderErrorText(coded(500, 'no app', 'open_failed'), en)).toContain('no app');
    expect(standaloneOpenFolderErrorText(new Error('boom'), ja)).toBe('フォルダを開けませんでした（boom）');
  });
});

describe('standaloneKeptText', () => {
  it('says nothing for nothing, and that the folder was not there for that alone', () => {
    expect(standaloneKeptText(en, 'x', [])).toBeNull();
    expect(standaloneKeptText(en, 'x', ['folder_missing'])).toBe('Deleted "x". Its folder was not there to begin with.');
  });

  it('gives the reason of each thing that stayed', () => {
    expect(standaloneKeptText(en, 'x', ['folder_link', 'transcripts_not_ours'])).toBe(
      'Deleted "x", but some of it stays: the folder is a link, so it was left. the history\'s folder holds a conversation from elsewhere, so it was left.',
    );
    expect(standaloneKeptText(ja, 'x', ['folder_failed'])).toBe('「x」を削除しましたが、一部が残っています: フォルダを削除できませんでした。');
  });
});

describe('names and lookups', () => {
  const chat = (id: number, title: string) => ({ id, title }) as StandaloneChat;

  it('says New chat for a chat with no name, in each language', () => {
    expect(standaloneDisplayTitle(chat(1, ''), en)).toBe('New chat');
    expect(standaloneDisplayTitle(chat(1, '  '), ja)).toBe('新しいチャット');
    expect(standaloneDisplayTitle(chat(1, 'Weather'), en)).toBe('Weather');
  });

  it('finds a chat by id, and nothing before the list is read', () => {
    expect(standaloneById([chat(1, 'a'), chat(2, 'b')], 2)?.title).toBe('b');
    expect(standaloneById([chat(1, 'a')], 5)).toBeUndefined();
    expect(standaloneById(undefined, 1)).toBeUndefined();
    expect(standaloneById([chat(1, 'a')], null)).toBeUndefined();
  });
});
