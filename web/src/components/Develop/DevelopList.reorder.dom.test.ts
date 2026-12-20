// @vitest-environment happy-dom
//
// Reordering the Develop list's cards (Issue #1532, docs/design.md §59 「カードと並べ替え」): the mouse drag and ⌥↑ / ⌥↓, on the list alone
// (the cache, the API and the focus are `DevelopScreen.reorder.dom.test.ts`).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RepoRecord, SessionRecord } from '../../api/types';
import { buildDevelopGroups } from '../../lib/develop';
import type { CreatingDevelop } from '../../lib/develop';
import { DevelopList } from './DevelopList';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repo = (id: number, name: string, over: Partial<RepoRecord> = {}): RepoRecord => ({
  id,
  develop_position: null,
  path: `/r/${name}`,
  owner: 'noi',
  name,
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  develop_worktree_dir: `/d/${name}`,
  develop_worktree_dir_display: `~/d/${name}`,
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: `~/r/${name}`,
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
  ...over,
});

const worktree = (id: number, repoId: number, dir: string, path = `/d/${dir}`): SessionRecord => ({
  id,
  develop_position: null,
  repo_id: repoId,
  kind: { type: 'local_branch', name: dir },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  head_unborn: false,
  merge_base_sha: 'b'.repeat(40),
  worktree_path: path,
  worktree_mode: 'develop',
  develop: true,
  branch_pr: null,
  branch_pr_branch: null,
  develop_owns_branch: true,
  created_at: '2026-09-01T09:00:00Z',
  updated_at: '2026-09-01T09:00:00Z',
  last_opened_at: '2026-09-01T09:00:00Z',
  remote_head: null,
  review_state: null,
  checks_state: null,
  checks_sha: null,
  conflict_state: null,
  conflict_sha: null,
  pr_state: null,
  pr_draft: null,
  head_label: null,
  setup: null,
});

function build(opts: { deleting?: number[]; deletingRepos?: number[]; creating?: CreatingDevelop[] } = {}) {
  return buildDevelopGroups(
    [worktree(10, 1, 'main', '/r/alpha'), worktree(11, 1, 'a1'), worktree(12, 1, 'a2'), worktree(13, 1, 'a3'), worktree(21, 2, 'b1'), worktree(31, 3, 'c1')],
    [repo(1, 'alpha', { clone_branch: 'main', clone_session_id: 10 }), repo(2, 'beta'), repo(3, 'gamma')],
    [],
    undefined,
    new Set(opts.deleting ?? []),
    opts.creating ?? [],
    new Set(opts.deletingRepos ?? []),
  );
}

// The layout the test gives happy-dom (it has none): the list is 0 to 400 high, each repository's card 120px under the last, and in it the worktree cards 42px apart from y + 30.
const SCROLL = { top: 0, bottom: 400, left: 0, width: 300 };
let scrollEl: HTMLElement;
function rect(top: number, height: number, left = 0, width = 300) {
  return { top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}
function mockLayout() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this === scrollEl) return rect(SCROLL.top, SCROLL.bottom - SCROLL.top);
    if (this.hasAttribute('data-repo-card')) {
      const i = [...scrollEl.querySelectorAll('[data-repo-card]')].indexOf(this);
      return rect(i * 120 - scrollEl.scrollTop, 110);
    }
    if (this.hasAttribute('data-worktree-card')) {
      const section = this.closest('[data-repo-card]')!;
      const i = [...scrollEl.querySelectorAll('[data-repo-card]')].indexOf(section);
      const k = [...section.querySelectorAll('[data-worktree-card]')].indexOf(this);
      return rect(i * 120 + 30 + k * 42 - scrollEl.scrollTop, 40, 6);
    }
    return rect(0, 0);
  });
}

let container: HTMLDivElement;
let root: Root;
const onReorder = vi.fn();
const onSelect = vi.fn();
const onToggleRepo = vi.fn();
const onNewIn = vi.fn();
const onDeleteRepo = vi.fn();
const onAddChat = vi.fn();
const onDelete = vi.fn();
let groups = build();

function render(props: Record<string, unknown> = {}) {
  act(() =>
    root.render(
      createElement(DevelopList, { groups, selectedId: null, onSelect, onToggleRepo, onNewIn, onDeleteRepo, onAddChat, onDelete, onReorder, ...props }),
    ),
  );
  scrollEl = container.querySelector('[data-repo-card]')!.parentElement!;
}

beforeEach(() => {
  [onReorder, onSelect, onToggleRepo, onNewIn, onDeleteRepo, onAddChat, onDelete].forEach((f) => f.mockReset());
  groups = build();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mockLayout();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const rowOf = (id: number) => container.querySelector<HTMLButtonElement>(`[data-worktree-card][data-session-id="${id}"] [data-row-key]`)!;
const toggle = (repoId: number) => container.querySelector<HTMLButtonElement>(`[data-repo-id="${repoId}"] h3 button`)!;
const card = (id: number) => container.querySelector<HTMLElement>(`[data-worktree-card][data-session-id="${id}"]`)!;
const line = () => container.querySelector<HTMLElement>('[data-drop-line]');
const status = () => container.querySelector('[role="status"]')!.textContent;

function ptr(type: string, y: number, x = 20, init: PointerEventInit = {}) {
  return new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, ...init });
}
function down(el: Element, y: number, init: PointerEventInit = {}) {
  act(() => void el.dispatchEvent(ptr('pointerdown', y, 20, init)));
}
function move(y: number, x = 20) {
  act(() => void document.dispatchEvent(ptr('pointermove', y, x)));
}
function up(y: number) {
  act(() => void document.dispatchEvent(ptr('pointerup', y)));
}
function esc() {
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
}

describe('dragging a worktree card', () => {
  it('under 4px is the click it always was: the row is chosen, the heading folds, nothing is moved', () => {
    render();
    down(rowOf(12), 100);
    move(103);
    up(103);
    act(() => rowOf(12).click());
    expect(onReorder).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);
    down(toggle(1), 10);
    move(12);
    up(12);
    act(() => toggle(1).click());
    expect(onToggleRepo).toHaveBeenCalledWith(1);
    expect(line()).toBeNull();
  });

  it('from 4px follows the pointer, draws the drop line between the cards, and drops there', () => {
    render();
    // Card 11 is 72 to 112, 12 is 114 to 154, 13 is 156 to 196 (in the list's coordinates).
    down(rowOf(11), 90);
    move(92);
    expect(line()).toBeNull();
    move(190);
    expect(card(11).style.transform).toBe('translateY(100px)');
    // Under 12's middle (134) and 13's (176): the gap after 13, the end of the card.
    expect(line()?.style.top).toBe('196px');
    expect(container.querySelector('nav')!.className).toMatch(/reordering/);
    move(120);
    // Under 11's own middle (92) and above 12's (134): where it already is, so no line.
    expect(line()).toBeNull();
    move(150);
    expect(line()?.style.top).toBe('154px');
    up(150);
    expect(onReorder).toHaveBeenCalledWith({ repoId: 1, sessionIds: [12, 11, 13] });
    expect(line()).toBeNull();
    expect(card(11).style.transform).toBe('');
  });

  it('does not drop where it already was', () => {
    render();
    down(rowOf(12), 130);
    move(140);
    move(110);
    up(110);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('swallows the click that ends a drag, so the row is not chosen and the heading does not fold', () => {
    render();
    down(rowOf(11), 90);
    move(190);
    up(190);
    act(() => rowOf(11).click());
    expect(onSelect).not.toHaveBeenCalled();
    down(toggle(1), 10);
    move(60);
    up(60);
    act(() => toggle(1).click());
    expect(onToggleRepo).not.toHaveBeenCalled();
    // Only that one click.
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        act(() => rowOf(11).click());
        expect(onSelect).toHaveBeenCalledTimes(1);
        resolve();
      }, 5),
    );
  });

  it('is undone by Esc', () => {
    render();
    down(rowOf(11), 90);
    move(190);
    expect(line()).not.toBeNull();
    esc();
    expect(line()).toBeNull();
    expect(card(11).style.transform).toBe('');
    up(190);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('stays in its repository: above the card it goes right under the default-branch row, below it to the end', () => {
    render();
    down(rowOf(13), 170);
    move(-60);
    up(-60);
    expect(onReorder).toHaveBeenLastCalledWith({ repoId: 1, sessionIds: [13, 11, 12] });
    down(rowOf(11), 90);
    // Over the next repository's card.
    move(250);
    up(250);
    expect(onReorder).toHaveBeenLastCalledWith({ repoId: 1, sessionIds: [12, 13, 11] });
  });

  it('can start from any row of the card, and only from the row buttons', () => {
    const many = buildDevelopGroups(
      [worktree(11, 1, 'a1'), worktree(12, 1, 'a2')],
      [repo(1, 'alpha')],
      [
        { session_id: 11, chat_id: 1, title: 'one', claude: null, removing: false },
        { session_id: 11, chat_id: 2, title: 'two', claude: null, removing: false },
        { session_id: 12, chat_id: 3, title: '', claude: null, removing: false },
      ],
    );
    render({ groups: many });
    const second = container.querySelectorAll<HTMLButtonElement>('[data-worktree-card][data-session-id="11"] [data-row-key]')[1];
    down(second, 40);
    move(120);
    expect(line()).not.toBeNull();
    esc();
    // The add-session button and the "…" never start one.
    for (const button of [
      container.querySelector('[aria-label^="New session in"]'),
      container.querySelector('[aria-haspopup="menu"]'),
    ]) {
      expect(button, 'the button is in the list').not.toBeNull();
      down(button!, 40);
      move(120);
      expect(line()).toBeNull();
      up(120);
    }
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('cannot start from the default-branch row, a worktree being made, a worktree being deleted, or the heading\'s + and ✕', () => {
    groups = build({ deleting: [12], creating: [{ key: 'k1', name: 'brand-new', repoId: 1 } as CreatingDevelop] });
    render();
    const cloneRow = container.querySelector<HTMLElement>('[data-clone] [data-row-key]')!;
    const creatingRow = container.querySelector<HTMLElement>('[data-creating-key] [data-row-key]')!;
    for (const el of [cloneRow, creatingRow, rowOf(12), container.querySelector<HTMLElement>('[data-repo-id="1"] [aria-label^="New worktree"]')!, container.querySelector<HTMLElement>('[data-repo-id="1"] [aria-label^="Delete repository"]')!]) {
      expect(el, 'the element is in the list').not.toBeNull();
      down(el, 40);
      move(150);
      expect(line()).toBeNull();
      up(150);
    }
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('does not start from a repository being deleted', () => {
    groups = build({ deletingRepos: [2] });
    render();
    down(toggle(2), 130);
    move(10);
    up(10);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('only with the main button', () => {
    render();
    down(rowOf(11), 90, { button: 2 });
    move(190);
    expect(line()).toBeNull();
  });

  it('scrolls the list while the pointer is near its edge', async () => {
    render();
    // happy-dom lays nothing out: scrollTop is a plain property here.
    scrollEl.scrollTop = 100;
    down(rowOf(11), 90 - 100 + 100);
    move(200);
    expect(card(11).style.transform).toBe('translateY(110px)');
    move(385);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(scrollEl.scrollTop).toBeGreaterThan(100);
    esc();
  });
});

describe('dragging a repository card', () => {
  it('moves it among the repositories from its heading, the toggle included', () => {
    render();
    // The cards are 0 to 110, 120 to 230 and 240 to 350.
    down(toggle(1), 10);
    move(14);
    move(330);
    expect(line()?.style.top).toBe('352px');
    up(330);
    expect(onReorder).toHaveBeenCalledWith({ repoIds: [2, 3, 1] });
  });

  it('draws the line above the first card inside the list, where it is not clipped', () => {
    render();
    down(toggle(3), 250);
    move(10);
    expect(line()?.style.top).toBe('0px');
    up(10);
    expect(onReorder).toHaveBeenCalledWith({ repoIds: [3, 1, 2] });
  });

  it('drops between two cards, and is undone by Esc', () => {
    render();
    down(toggle(3), 250);
    move(100);
    expect(line()?.style.top).toBe('114px');
    esc();
    expect(line()).toBeNull();
    up(100);
    down(toggle(3), 250);
    move(100);
    up(100);
    expect(onReorder).toHaveBeenCalledWith({ repoIds: [1, 3, 2] });
  });
});

describe('where reordering is not offered', () => {
  it('draws no drag, no keys and no live region without onReorder', () => {
    render({ onReorder: undefined });
    down(rowOf(11), 90);
    move(190);
    expect(line()).toBeNull();
    act(() => void rowOf(11).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })));
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
});

describe('⌥↑ / ⌥↓', () => {
  function key(el: Element, k: string, init: KeyboardEventInit = { altKey: true }) {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => void el.dispatchEvent(e));
    return e;
  }

  it('moves the worktree card one place and says where it went', () => {
    render();
    const e = key(rowOf(11), 'ArrowDown');
    expect(e.defaultPrevented).toBe(true);
    expect(onReorder).toHaveBeenCalledWith({ repoId: 1, sessionIds: [12, 11, 13] });
    expect(status()).toBe('Moved to 2 of 3');
    key(rowOf(13), 'ArrowUp');
    expect(onReorder).toHaveBeenLastCalledWith({ repoId: 1, sessionIds: [11, 13, 12] });
    expect(status()).toBe('Moved to 2 of 3');
  });

  it('does nothing at the ends, and on the default-branch row, a worktree being made and a plain arrow', () => {
    groups = build({ creating: [{ key: 'k1', name: 'brand-new', repoId: 1 } as CreatingDevelop] });
    render();
    key(rowOf(11), 'ArrowUp');
    key(rowOf(13), 'ArrowDown');
    key(container.querySelector('[data-clone] [data-row-key]')!, 'ArrowDown');
    key(container.querySelector('[data-creating-key] [data-row-key]')!, 'ArrowDown');
    key(rowOf(12), 'ArrowDown', {});
    key(rowOf(12), 'ArrowDown', { altKey: true, shiftKey: true });
    key(rowOf(12), 'ArrowDown', { altKey: true, metaKey: true });
    expect(onReorder).not.toHaveBeenCalled();
    expect(status()).toBe('');
  });

  it('moves a repository card from its heading\'s toggle, and says where it went', () => {
    render();
    key(toggle(2), 'ArrowUp');
    expect(onReorder).toHaveBeenCalledWith({ repoIds: [2, 1, 3] });
    expect(status()).toBe('Moved to 1 of 3');
    key(toggle(1), 'ArrowUp');
    expect(onReorder).toHaveBeenCalledTimes(1);
  });
});

describe('giving a drag up', () => {
  const stillBusy = () => container.querySelector('nav')!.className.includes('reordering');

  it('swallows the click of the release after Esc, even back over the row that was pressed', () => {
    render();
    down(rowOf(11), 90);
    move(190);
    esc();
    move(90);
    up(90);
    act(() => rowOf(11).click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(onReorder).not.toHaveBeenCalled();
    expect(card(11).style.transform).toBe('');
  });

  it('lets the next click through after a cancelled drag (Esc), and after one that was given up', async () => {
    render();
    down(rowOf(11), 90);
    move(190);
    esc();
    up(190);
    await new Promise((r) => setTimeout(r, 5));
    act(() => rowOf(11).click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    down(rowOf(11), 90);
    move(190);
    act(() => void document.dispatchEvent(new Event('contextmenu', { bubbles: true, cancelable: true })));
    // No release follows a menu, so nothing is waiting to swallow the click that comes next.
    act(() => rowOf(11).click());
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('leaves Esc alone before the press has moved far enough to be a drag', () => {
    render();
    down(rowOf(11), 90);
    move(92);
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => void document.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(false);
    up(92);
  });

  it('stops when a move says no button is down (the release was missed), and a new press works', () => {
    render();
    down(rowOf(11), 90);
    move(190);
    act(() => void document.dispatchEvent(ptr('pointermove', 150, 20, { buttons: 0 })));
    expect(line()).toBeNull();
    expect(card(11).style.transform).toBe('');
    expect(stillBusy()).toBe(false);
    // Moving without a button starts nothing.
    move(190);
    expect(line()).toBeNull();
    down(rowOf(11), 90);
    move(190);
    up(190);
    expect(onReorder).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a context menu', () => document.dispatchEvent(new Event('contextmenu', { bubbles: true, cancelable: true }))],
    ['pointercancel', () => document.dispatchEvent(ptr('pointercancel', 190))],
    ['the window losing focus', () => window.dispatchEvent(new Event('blur'))],
  ])('stops on %s: nothing is moved and the card is back', (_name, fire) => {
    render();
    down(rowOf(11), 90);
    move(190);
    expect(line()).not.toBeNull();
    act(() => void fire());
    expect(line()).toBeNull();
    expect(card(11).style.transform).toBe('');
    move(150);
    up(150);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('puts the card back and takes the listeners off when the list goes away mid-drag', () => {
    render();
    const el = card(11);
    const remove = vi.spyOn(document, 'removeEventListener');
    down(rowOf(11), 90);
    move(190);
    expect(el.style.transform).not.toBe('');
    act(() => root.render(createElement('div')));
    expect(el.style.transform).toBe('');
    expect(remove.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'contextmenu', 'keydown']));
    remove.mockRestore();
  });

  it('follows the list when it scrolls under the pointer', () => {
    render();
    down(rowOf(11), 90);
    move(190);
    expect(card(11).style.transform).toBe('translateY(100px)');
    scrollEl.scrollTop = 30;
    act(() => void scrollEl.dispatchEvent(new Event('scroll')));
    expect(card(11).style.transform).toBe('translateY(130px)');
    esc();
    up(190);
  });
});
