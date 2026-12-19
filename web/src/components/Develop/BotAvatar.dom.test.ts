// @vitest-environment happy-dom
//
// A bot's avatar (docs/design.md §88): its own image, the colour tile with a preset, unknown values, and the fall back to the tile.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BotAvatar } from './BotAvatar';
import type { BotAvatarSource } from './BotAvatar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(bot: BotAvatarSource, size = 28, src?: string | null) {
  act(() => root.render(createElement(BotAvatar, { bot, size, src })));
}

const img = () => container.querySelector('img');
const tile = () => container.querySelector('svg[data-bot-avatar="tile"]');

describe('BotAvatar', () => {
  it('shows the bot\'s own image, empty alt, not lazy, versioned by `avatar`', () => {
    render({ id: 5, icon: 'cat', color: 'pink', avatar: '2026-11-30T09:00:00Z' });
    const el = img()!;
    expect(el.getAttribute('src')).toBe('/api/bots/5/avatar?v=2026-11-30T09%3A00%3A00Z');
    expect(el.getAttribute('alt')).toBe('');
    expect(el.hasAttribute('loading')).toBe(false);
    expect(el.getAttribute('width')).toBe('28');
    expect(tile()).toBeNull();
  });

  it('is a colour tile with the preset when there is no image', () => {
    render({ id: 5, icon: 'cat', color: 'pink', avatar: null }, 40);
    expect(img()).toBeNull();
    const el = tile()!;
    expect([el.getAttribute('data-icon'), el.getAttribute('data-color')]).toEqual(['cat', 'pink']);
    expect(el.getAttribute('width')).toBe('40');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelector('rect')!.getAttribute('rx')).toBe('8.8');
    expect(el.querySelector('g')!.getAttribute('transform')).toBe('translate(8 8) scale(1.5)');
  });

  it('draws the default (robot, gray) for null and for values it does not know', () => {
    render({ id: 5, icon: null, color: null, avatar: null });
    expect([tile()!.getAttribute('data-icon'), tile()!.getAttribute('data-color')]).toEqual(['robot', 'gray']);
    render({ id: 5, icon: 'dragon', color: 'chartreuse', avatar: null });
    expect([tile()!.getAttribute('data-icon'), tile()!.getAttribute('data-color')]).toEqual(['robot', 'gray']);
  });

  it('falls to the tile when the image fails to load, and tries a new image again', () => {
    render({ id: 5, icon: 'clock', color: 'blue', avatar: 'v1' });
    act(() => {
      img()!.dispatchEvent(new Event('error'));
    });
    expect(img()).toBeNull();
    expect(tile()!.getAttribute('data-icon')).toBe('clock');
    render({ id: 5, icon: 'clock', color: 'blue', avatar: 'v2' });
    expect(img()!.getAttribute('src')).toBe('/api/bots/5/avatar?v=v2');
  });

  it('`src` replaces the bot\'s image, and null forces the tile', () => {
    render({ id: 5, icon: 'robot', color: 'red', avatar: 'v1' }, 36, 'blob:chosen');
    expect(img()!.getAttribute('src')).toBe('blob:chosen');
    render({ id: 5, icon: 'robot', color: 'red', avatar: 'v1' }, 36, null);
    expect(img()).toBeNull();
    expect(tile()!.getAttribute('data-color')).toBe('red');
  });
});
