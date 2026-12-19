// @vitest-environment happy-dom
//
// DefinitionPicker (docs/design.md §10 「定義が複数あるとき」): rows, keys, closing.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeclRef } from '../../api/types';
import { DefinitionPicker } from './DefinitionPicker';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const decl = (over: Partial<DeclRef>): DeclRef => ({
  path: 'src/types.ts',
  key: 'interface:W',
  name: 'W',
  kind: 'interface',
  start_line: 3,
  end_line: 9,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: null,
  resolved_line: 4,
  resolved_char: 10,
  narrowed: false,
  head_end_line: null,
  ...over,
});

const A = decl({});
const B = decl({ path: 'src/w.ts', key: 'class:W', kind: 'class', resolved_line: 12, in_diff: true, status: 'modified' });

let container: HTMLDivElement;
let root: Root;
const onSelect = vi.fn();
const onClose = vi.fn();

async function mount() {
  await act(async () => {
    root.render(createElement(DefinitionPicker, { title: '2 definitions', candidates: [A, B], point: { x: 10, y: 10 }, onSelect, onClose }));
  });
}
const key = (k: string) =>
  act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));

beforeEach(() => {
  onSelect.mockReset();
  onClose.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DefinitionPicker', () => {
  it('shows the heading and a row per candidate: path:line, label, badge for one in the diff', async () => {
    await mount();
    expect(document.body.textContent).toContain('2 definitions');
    const [r0, r1] = rows();
    expect(r0.textContent).toContain('src/types.ts:4');
    expect(r0.textContent).toContain('interface W');
    expect(r1.textContent).toContain('src/w.ts:12');
    expect(r1.textContent).toContain('class W');
    expect(r0.querySelector('[title]')).toBeNull();
    expect(r1.querySelector('[title="modified"]')).not.toBeNull();
  });

  it('Down then Enter chooses the second; Up wraps', async () => {
    await mount();
    await key('ArrowDown');
    await key('Enter');
    expect(onSelect).toHaveBeenCalledWith(B);
    onSelect.mockReset();
    await key('ArrowUp'); // second -> first
    await key('ArrowUp'); // wraps to the last
    await key('Enter');
    expect(onSelect).toHaveBeenCalledWith(B);
  });

  it('a click chooses that row', async () => {
    await mount();
    await act(async () => {
      rows()[1].click();
    });
    expect(onSelect).toHaveBeenCalledWith(B);
  });

  it('Esc, a mousedown outside, and a scroll elsewhere close it; one inside does not', async () => {
    await mount();
    await key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      rows()[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => {
      document.body.dispatchEvent(new Event('scroll'));
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('keeps every key from the page while open', async () => {
    const pageKey = vi.fn();
    window.addEventListener('keydown', pageKey);
    await mount();
    await key('j');
    await key('ArrowDown');
    window.removeEventListener('keydown', pageKey);
    expect(pageKey).not.toHaveBeenCalled();
  });

  describe('call marks (§72)', () => {
    const mountWith = async (candidates: DeclRef[]) => {
      await act(async () => {
        root.render(createElement(DefinitionPicker, { title: 'x', candidates, point: { x: 10, y: 10 }, onSelect, onClose }));
      });
    };
    const inDiff = (over: Partial<DeclRef>) => decl({ in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false, ...over });

    it('gives no ring to a row outside the diff or unchanged in it, and does not count it as marked (Issue #1367)', async () => {
      await mountWith([
        inDiff({ path: 'a.ts', status: 'unchanged' }),
        decl({ path: 'b.ts', key: 'func:b', in_diff: false }),
        inDiff({ path: 'c.ts', status: 'added' }),
      ]);
      const dots = rows().map((r) => r.querySelector<HTMLElement>('[data-call-mark]'));
      expect(dots.map((d) => d?.getAttribute('data-kind'))).toEqual(['unviewed', undefined, undefined]);
      // The row with a dot is still the one on top; the rest keep their order.
      expect(rows()[0].textContent).toContain('c.ts');
      expect(rows()[1].textContent).toContain('a.ts');
      expect(rows()[2].textContent).toContain('b.ts');
    });

    it('leads an added / modified row in the diff with the dot of its Viewed state', async () => {
      await mountWith([
        inDiff({ path: 'a.ts', status: 'added' }),
        inDiff({ path: 'b.ts', viewed: true }),
        inDiff({ path: 'c.ts', viewed: true, changed_since_viewed: true }),
        inDiff({ path: 'd.ts', viewed: null, changed_since_viewed: null }), // no Viewed state (Commits / Develop): no mark
      ]);
      const dots = rows().map((r) => r.querySelector<HTMLElement>('[data-call-mark]'));
      expect(dots.map((d) => d?.getAttribute('data-kind'))).toEqual(['unviewed', 'viewed', 'changed', undefined]);
      expect(dots[0]!.getAttribute('title')).toBe('Added · Not viewed');
      expect(dots[1]!.getAttribute('title')).toBe('Modified · Viewed');
      expect(dots[2]!.getAttribute('title')).toBe('Modified · Changed since viewed');
      // Before the path, and the badge stays.
      const r = rows()[0];
      expect(r.firstElementChild!.querySelector('[data-call-mark]')).not.toBeNull();
      expect(r.querySelector('[title="added"]')).not.toBeNull();
    });

    it('gives rows without a mark an empty slot of the same class and place as a marked row', async () => {
      await mountWith([
        inDiff({ path: 'm.ts' }),
        inDiff({ status: 'unchanged' }),
        inDiff({ status: 'deleted' }),
        inDiff({ in_diff: false }),
        inDiff({ key: null }),
      ]);
      const [marked, ...others] = rows();
      const markedSlot = marked.firstElementChild!;
      expect(markedSlot.hasAttribute('data-call-mark-slot')).toBe(true);
      expect(markedSlot.querySelector('[data-call-mark]')).not.toBeNull();
      for (const r of others) {
        expect(r.querySelector('[data-call-mark]')).toBeNull();
        const slot = r.firstElementChild!;
        expect(slot.hasAttribute('data-call-mark-slot')).toBe(true);
        expect(slot.className).toBe(markedSlot.className);
        expect(slot.childElementCount).toBe(0);
      }
    });

    it('has no slot at all when no row has a mark', async () => {
      await mountWith([inDiff({ status: 'unchanged' }), inDiff({ viewed: null, changed_since_viewed: null }), decl({ path: 'x.ts' })]);
      expect(document.querySelector('[data-call-mark-slot]')).toBeNull();
      expect(document.querySelector('[data-call-mark]')).toBeNull();
    });

    it('a row of a list from Commits (Viewed null) has no mark', async () => {
      await mountWith([B]); // modified, in the diff, viewed null
      expect(document.querySelector('[data-call-mark]')).toBeNull();
    });

    describe('order (§10)', () => {
      const names = () => rows().map((r) => r.querySelector('[class*="path"]')!.textContent);

      it('puts rows with a mark above rows without, keeping the given order inside each group', async () => {
        await mountWith([
          decl({ path: 'u1.ts' }),
          inDiff({ path: 'm1.ts', viewed: true }), // viewed before not viewed: not reordered by Viewed
          decl({ path: 'u2.ts' }),
          inDiff({ path: 'm2.ts' }),
          inDiff({ path: 'm3.ts', viewed: true, changed_since_viewed: true }),
        ]);
        expect(names()).toEqual(['m1.ts:4', 'm2.ts:4', 'm3.ts:4', 'u1.ts:4', 'u2.ts:4']);
      });

      it('keeps the given order when no row has a mark', async () => {
        await mountWith([decl({ path: 'z.ts' }), inDiff({ path: 'y.ts', status: 'unchanged' }), decl({ path: 'x.ts' })]);
        expect(names()).toEqual(['z.ts:4', 'y.ts:4', 'x.ts:4']);
      });

      it('Enter right after opening chooses the first row after sorting, not the first given', async () => {
        const u = decl({ path: 'u.ts' });
        const m = inDiff({ path: 'm.ts' });
        await mountWith([u, m]);
        const list = document.querySelector('[role="listbox"]')!;
        expect(list.getAttribute('aria-activedescendant')).toBe(rows()[0].id);
        expect(rows()[0].textContent).toContain('m.ts');
        await key('Enter');
        expect(onSelect).toHaveBeenCalledWith(m);
      });

      it('starts at the top after sorting: Enter chooses it, Down moves to the second', async () => {
        const u = decl({ path: 'u.ts' });
        const m1 = inDiff({ path: 'm1.ts' });
        const m2 = inDiff({ path: 'm2.ts' });
        await mountWith([u, m1, m2]);
        expect(rows().map((r) => r.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
        await key('ArrowDown');
        expect(rows()[1].getAttribute('aria-selected')).toBe('true');
        await key('Enter');
        expect(onSelect).toHaveBeenCalledWith(m2);
        onSelect.mockReset();
        await key('ArrowUp');
        await key('ArrowUp'); // wraps to the last: the first row without a mark
        await key('Enter');
        expect(onSelect).toHaveBeenCalledWith(u);
      });
    });
  });
});
