import { describe, expect, it } from 'vitest';

import {
  clampDevelopPanelWidth,
  DEFAULT_DEVELOP_PANEL_WIDTH,
  DEVELOP_PANEL_ORDER,
  developPanelForm,
  developPanelHidden,
  developRailShown,
  effectiveDevelopPanel,
  isDevelopPanelId,
  maxDockedDevelopPanelWidth,
  MIN_DEVELOP_CHAT_WIDTH,
} from './developPanel';

// docs/design.md §68 「画面」「並べる・重ねる」
describe('the Develop right panel', () => {
  it('has Files, Calls, Usages, Details, Conversations and Checks, in the Review rail\'s order and ids (no Threads)', () => {
    expect([...DEVELOP_PANEL_ORDER]).toEqual(['files', 'calls', 'callers', 'reviewers', 'conversation', 'checks']);
    expect(isDevelopPanelId('checks')).toBe(true);
    expect(isDevelopPanelId('files')).toBe(true);
    expect(isDevelopPanelId('threads')).toBe(false);
    expect(isDevelopPanelId(null)).toBe(false);
  });

  // docs/design.md §69 「右のレール」
  it('hides the diff\'s panels while the chat shows and the pull request\'s while there is none', () => {
    const chatPr = { diff: false, pr: true };
    const diffPr = { diff: true, pr: true };
    const diffNoPr = { diff: true, pr: false };
    const chatNoPr = { diff: false, pr: false };
    expect(DEVELOP_PANEL_ORDER.filter((id) => !developPanelHidden(id, chatPr))).toEqual(['reviewers', 'conversation', 'checks']);
    expect(DEVELOP_PANEL_ORDER.filter((id) => !developPanelHidden(id, diffPr))).toEqual([...DEVELOP_PANEL_ORDER]);
    expect(DEVELOP_PANEL_ORDER.filter((id) => !developPanelHidden(id, diffNoPr))).toEqual(['files', 'calls', 'callers']);
    expect(developRailShown(chatPr)).toBe(true);
    expect(developRailShown(diffNoPr)).toBe(true);
    expect(developRailShown(chatNoPr)).toBe(false);
  });

  it('draws a panel the screen hides as closed (chat) or as Files (changes), and never changes the saved one', () => {
    expect(effectiveDevelopPanel('files', { diff: false, pr: true })).toBeNull();
    expect(effectiveDevelopPanel('callers', { diff: false, pr: true })).toBeNull();
    expect(effectiveDevelopPanel('checks', { diff: false, pr: true })).toBe('checks');
    expect(effectiveDevelopPanel('files', { diff: true, pr: true })).toBe('files');
    expect(effectiveDevelopPanel('checks', { diff: true, pr: false })).toBe('files');
    expect(effectiveDevelopPanel(null, { diff: true, pr: true })).toBeNull();
  });

  it('clamps the width like the sidebar (200 to 600px); a value that is not a number is the default', () => {
    expect(clampDevelopPanelWidth(100)).toBe(200);
    expect(clampDevelopPanelWidth(900)).toBe(600);
    expect(clampDevelopPanelWidth(321)).toBe(321);
    expect(clampDevelopPanelWidth(900, 420)).toBe(420);
    expect(clampDevelopPanelWidth('x')).toBe(DEFAULT_DEVELOP_PANEL_WIDTH);
    expect(clampDevelopPanelWidth(Number.NaN)).toBe(DEFAULT_DEVELOP_PANEL_WIDTH);
  });

  it('is closed while closed, beside the chat while it keeps 400px, and a card below that', () => {
    expect(MIN_DEVELOP_CHAT_WIDTH).toBe(400);
    // window = list 260 + panel 360 + rail 40 + chat 400
    expect(developPanelForm(false, 3000, 260, 360)).toBe('closed');
    expect(developPanelForm(true, 1060, 260, 360)).toBe('docked');
    expect(developPanelForm(true, 1059, 260, 360)).toBe('card');
  });

  it('the resizer\'s upper limit leaves the chat 400px, within 200 to 600', () => {
    expect(maxDockedDevelopPanelWidth(1200, 260)).toBe(500);
    expect(maxDockedDevelopPanelWidth(3000, 260)).toBe(600);
    expect(maxDockedDevelopPanelWidth(800, 260)).toBe(200);
  });
});
