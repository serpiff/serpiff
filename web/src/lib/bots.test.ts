// What the Bots dialogs say (docs/design.md §76): the limits of the input, the refusals of the server, the folder that was kept.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import { BOT_NAME_MAX, botById, botErrorFor, botErrorText, botNameProblem, botPurposeLength, botPurposeProblem, folderKeptText, isBotGone, normalizePurpose, openFolderErrorText } from './bots';

const en = translator('en');
const ja = translator('ja');
const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

describe('input limits', () => {
  it('count characters after cutting the ends: 1 to 64 for a name, 1 to 1000 for a purpose', () => {
    expect(botNameProblem('', en)).toBe('Enter a name.');
    expect(botNameProblem('   ', en)).toBe('Enter a name.');
    expect(botNameProblem('a', en)).toBeNull();
    expect(botNameProblem(` ${'a'.repeat(BOT_NAME_MAX)} `, en)).toBeNull();
    expect(botNameProblem('a'.repeat(BOT_NAME_MAX + 1), en)).toBe('The name can be up to 64 characters.');
    expect(botNameProblem('あ'.repeat(64), en)).toBeNull();
    expect(botNameProblem('😀'.repeat(65), en)).not.toBeNull();
    expect(botPurposeProblem(' ', en)).toBe('Enter a purpose.');
    expect(botPurposeProblem('p'.repeat(1000), en)).toBeNull();
    expect(botPurposeProblem('p'.repeat(1001), en)).toBe('The purpose can be up to 1000 characters (now 1001).');
  });

  it('are worded in Japanese without spaces around the numbers', () => {
    expect(botNameProblem('a'.repeat(65), ja)).toBe('名前は64文字までです。');
    expect(botPurposeProblem('p'.repeat(1001), ja)).toBe('目的は1000文字までです（今は1001文字）。');
  });
});

describe('normalizePurpose', () => {
  it('turns CRLF and a lone CR into LF, cuts the ends and squeezes blank lines like the server', () => {
    expect(normalizePurpose('one\r\ntwo')).toBe('one\ntwo');
    expect(normalizePurpose('\n  one\n\n \t \n\r\n\ntwo  \n\n')).toBe('one\ntwo');
    expect(normalizePurpose('one\rtwo\r\r\rthree')).toBe('one\ntwo\nthree');
    expect(normalizePurpose('a\tb\n\t\nc')).toBe('a\tb\nc');
    expect(normalizePurpose(' \n ')).toBe('');
  });

  it('counts the kept line breaks and characters, not UTF-16 units', () => {
    expect(botPurposeLength('a\n\n\nb')).toBe(3);
    expect(botPurposeLength('😀\n😀')).toBe(3);
    expect(botPurposeProblem(`${'a'.repeat(500)}\n\n${'b'.repeat(499)}`, en)).toBeNull();
    expect(botPurposeProblem(`${'a'.repeat(500)}\n${'b'.repeat(500)}`, en)).not.toBeNull();
  });
});

describe('botErrorText', () => {
  it('words 409 name_taken and path_exists, and 400 invalid_bot with the server\'s message', () => {
    expect(botErrorText(coded(409, 'x', 'name_taken'), en)).toBe('Another bot has this name already.');
    expect(botErrorText(coded(409, 'x', 'path_exists'), en)).toContain('isn\'t a serpiff bot\'s folder');
    expect(botErrorText(coded(400, 'name must be one line', 'invalid_bot'), en)).toBe("The name or the purpose can't be used: name must be one line");
    expect(botErrorText(coded(409, 'x', 'name_taken'), ja)).toBe('同じ名前のbotがすでにあります。');
  });

  it('says another error with its message', () => {
    expect(botErrorText(new ApiError(500, 'disk full'), en)).toBe("Couldn't save the bot (disk full)");
    expect(botErrorText('weird', ja)).toBe('botを保存できませんでした（）');
  });
});

describe('botErrorFor', () => {
  it('says which field a refusal is about: the name for the 409s, the one the 400 names', () => {
    expect(botErrorFor(coded(409, 'x', 'name_taken'), en).field).toBe('name');
    expect(botErrorFor(coded(409, 'x', 'path_exists'), en).field).toBe('name');
    expect(botErrorFor(coded(400, 'the name must be 1 to 64 characters', 'invalid_bot'), en).field).toBe('name');
    expect(botErrorFor(coded(400, 'the purpose must not have control characters', 'invalid_bot'), en).field).toBe('purpose');
    expect(botErrorFor(coded(400, 'the icon `dragon` is not one of the presets', 'invalid_bot'), en).field).toBeNull();
    expect(botErrorFor(coded(400, 'the color `navy` is not one of the presets', 'invalid_bot'), en).field).toBeNull();
    expect(botErrorFor(new ApiError(500, 'x'), en).field).toBeNull();
  });
});

describe('isBotGone and openFolderErrorText', () => {
  it('knows a 404 no_such_bot, and words the folder\'s two refusals', () => {
    expect(isBotGone(coded(404, 'no such bot', 'no_such_bot'))).toBe(true);
    expect(isBotGone(coded(404, 'x', 'session_not_found'))).toBe(false);
    expect(isBotGone(new Error('x'))).toBe(false);
    expect(openFolderErrorText(coded(409, 'x', 'bot_folder_missing'), en)).toBe("The bot's folder is missing. Put it back, or delete the bot.");
    expect(openFolderErrorText(coded(409, 'x', 'bot_folder_missing'), ja)).toBe('botのフォルダが見つかりません。フォルダを元に戻すか、botを削除してください。');
    expect(openFolderErrorText(coded(500, '`open` failed: exit 1', 'open_failed'), en)).toBe("Couldn't open the folder in the file manager (`open` failed: exit 1)");
    expect(openFolderErrorText(new Error('boom'), en)).toBe("Couldn't open the folder (boom)");
  });
});

describe('folderKeptText', () => {
  it('says nothing with no note, "it was not there" for a missing folder (no contradiction), and the reasons otherwise', () => {
    expect(folderKeptText(en, 'x', [])).toBeNull();
    expect(folderKeptText(en, 'release', ['missing'])).toBe('Deleted "release". Its folder was not there to begin with.');
    expect(folderKeptText(ja, 'release', ['missing'])).toBe('「release」を削除しました。フォルダはもともとありませんでした。');
    expect(folderKeptText(en, 'x', ['link', 'failed'])).toBe('Deleted "x", but its folder stays: the folder is a link. the folder couldn\'t be removed.');
    for (const note of ['link', 'not_managed', 'in_use', 'failed'] as const) {
      expect(folderKeptText(ja, 'ボット', [note])).toMatch(/^「ボット」を削除しましたが、フォルダは残っています：.+。$/);
    }
  });
});

describe('botById', () => {
  it('finds a bot, or none while the list is not read', () => {
    const list = [{ id: 1 }, { id: 2 }] as never[];
    expect(botById(list, 2)).toBe(list[1]);
    expect(botById(list, 3)).toBeUndefined();
    expect(botById(undefined, 1)).toBeUndefined();
    expect(botById(list, null)).toBeUndefined();
  });
});
