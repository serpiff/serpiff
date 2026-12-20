import { describe, expect, it } from 'vitest';

import { parseForwardedAction } from './otherWindow';

describe('parseForwardedAction', () => {
  it('accepts each known action with well-formed arguments', () => {
    expect(parseForwardedAction({ action: 'setAppMode', args: ['develop'] })).toEqual({ action: 'setAppMode', args: ['develop'] });
    expect(parseForwardedAction({ action: 'openSessionInReview', args: [3] })).not.toBeNull();
    expect(parseForwardedAction({ action: 'openChatInDevelop', args: [3, 4] })).not.toBeNull();
    expect(parseForwardedAction({ action: 'requestDevelopFromPr', args: [3, 4] })).not.toBeNull();
    expect(parseForwardedAction({ action: 'openStandaloneInDevelop', args: [3] })).not.toBeNull();
  });

  it('drops an unknown name, a wrong count and a wrong type', () => {
    expect(parseForwardedAction({ action: 'setSelectedSessionId', args: [3] })).toBeNull();
    expect(parseForwardedAction({ action: 'toString', args: [] })).toBeNull();
    expect(parseForwardedAction({ action: 'openChatInDevelop', args: [3] })).toBeNull();
    expect(parseForwardedAction({ action: 'openBotInDevelop', args: ['3'] })).toBeNull();
    expect(parseForwardedAction({ action: 'openBotInDevelop', args: [-1] })).toBeNull();
    expect(parseForwardedAction({ action: 'openStandaloneInDevelop', args: ['3'] })).toBeNull();
    expect(parseForwardedAction({ action: 'setAppMode', args: ['other'] })).toBeNull();
    expect(parseForwardedAction({ action: 'setAppMode' })).toBeNull();
    expect(parseForwardedAction(null)).toBeNull();
    expect(parseForwardedAction('setAppMode')).toBeNull();
  });
});
