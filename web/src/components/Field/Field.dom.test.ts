// @vitest-environment happy-dom
//
// The shared TextInput / TextArea / Select / Checkbox (docs/design.md §52):
// aria-invalid, the ref and the remaining props reaching the inner element,
// disabled, autocapitalize / autocorrect defaulting to off on TextInput /
// TextArea (and a caller's value overriding them), and the Checkbox's label /
// hint / aria-label-only forms.

import { act, createElement, createRef } from 'react';
import type { ComponentType, ReactElement, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Checkbox } from './Checkbox';
import { Select } from './Select';
import { TextArea } from './TextArea';
import { TextInput } from './TextInput';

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

function render(node: Parameters<Root['render']>[0]) {
  act(() => root.render(node));
}

const OPTION = createElement('option', { value: 'a' }, 'A');

type Props = Record<string, unknown>;
/** The four parts take different props; the shared tests pass them loosely. */
const loose = (c: unknown) => c as ComponentType<Props>;

const PARTS: { name: string; tag: string; make: (props: Props) => ReactElement }[] = [
  { name: 'TextInput', tag: 'input', make: (p) => createElement(loose(TextInput), p) },
  { name: 'TextArea', tag: 'textarea', make: (p) => createElement(loose(TextArea), p) },
  { name: 'Select', tag: 'select', make: (p) => createElement(loose(Select), p, OPTION) },
  { name: 'Checkbox', tag: 'input', make: (p) => createElement(loose(Checkbox), p) },
];

describe.each(PARTS)('$name', ({ name, tag, make }) => {
  const inner = () => container.querySelector(tag)!;

  // Checkbox has no `invalid` prop (docs/design.md §52).
  it.skipIf(name === 'Checkbox')('sets aria-invalid="true" for invalid', () => {
    render(make({ invalid: true }));
    expect(inner().getAttribute('aria-invalid')).toBe('true');
    render(make({}));
    expect(inner().hasAttribute('aria-invalid')).toBe(false);
  });

  it('passes a caller aria-invalid to the inner element, also with invalid={false}', () => {
    render(make({ 'aria-invalid': 'true' }));
    expect(inner().getAttribute('aria-invalid')).toBe('true');
    if (name !== 'Checkbox') {
      render(make({ 'aria-invalid': 'true', invalid: false }));
      expect(inner().getAttribute('aria-invalid')).toBe('true');
    }
  });

  it('passes the ref to the inner element', () => {
    const ref = createRef<HTMLElement>() as RefObject<HTMLElement | null>;
    render(make({ ref }));
    expect(ref.current).toBe(inner());
    expect(ref.current?.tagName.toLowerCase()).toBe(tag);
  });

  it('passes name, data-* and onChange to the inner element', () => {
    const onChange = vi.fn();
    render(make({ name: 'field', 'data-x': '1', onChange }));
    const el = inner();
    expect(el.getAttribute('name')).toBe('field');
    expect(el.getAttribute('data-x')).toBe('1');
    act(() => {
      if (el.getAttribute('type') === 'checkbox') (el as HTMLInputElement).click();
      else if (tag === 'select') el.dispatchEvent(new Event('change', { bubbles: true }));
      else {
        // React listens to `input` for text fields; set the value through the native setter.
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, 'x');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    expect(onChange).toHaveBeenCalled();
  });

  // Select and Checkbox are not text entry (docs/design.md §52).
  it.skipIf(name === 'Select' || name === 'Checkbox')('turns autocapitalize and autocorrect off by default', () => {
    render(make({}));
    expect(inner().getAttribute('autocapitalize')).toBe('off');
    expect(inner().getAttribute('autocorrect')).toBe('off');
  });

  // Select and Checkbox are not text entry (docs/design.md §52).
  it.skipIf(name === 'Select' || name === 'Checkbox')('lets a caller override autocapitalize and autocorrect', () => {
    render(make({ autoCapitalize: 'sentences', autoCorrect: 'on' }));
    expect(inner().getAttribute('autocapitalize')).toBe('sentences');
    expect(inner().getAttribute('autocorrect')).toBe('on');
  });

  it('puts disabled on the inner element', () => {
    render(make({ disabled: true }));
    expect((inner() as HTMLInputElement).disabled).toBe(true);
  });
});

describe('TextInput / TextArea / Select details', () => {
  it('TextInput takes size as the step, not the native attribute, and passes placeholder and type', () => {
    render(createElement(TextInput, { size: 'sm', placeholder: 'p', type: 'search' }));
    const el = container.querySelector('input')!;
    expect(el.dataset.size).toBe('sm');
    expect(el.hasAttribute('size')).toBe(false);
    expect(el.placeholder).toBe('p');
    expect(el.type).toBe('search');
  });

  it('TextInput defaults to md and mono is a data attribute', () => {
    render(createElement(TextInput, { mono: true }));
    const el = container.querySelector('input')!;
    expect(el.dataset.size).toBe('md');
    expect(el.dataset.mono).toBe('true');
    render(createElement(TextInput, {}));
    expect(container.querySelector('input')!.hasAttribute('data-mono')).toBe(false);
  });

  it('TextInput className goes on the input', () => {
    render(createElement(TextInput, { className: 'outer' }));
    expect(container.querySelector('input')!.classList.contains('outer')).toBe(true);
  });

  it('TextArea className goes on the textarea, and mono is a data attribute', () => {
    render(createElement(TextArea, { className: 'outer', mono: true }));
    const el = container.querySelector('textarea')!;
    expect(el.classList.contains('outer')).toBe(true);
    expect(el.dataset.mono).toBe('true');
  });

  it('Select: className on the wrapper, data-size on the select', () => {
    render(createElement(Select, { className: 'outer', size: 'sm' }, OPTION));
    const select = container.querySelector('select')!;
    expect(select.classList.contains('outer')).toBe(false);
    expect(select.parentElement!.classList.contains('outer')).toBe(true);
    expect(select.dataset.size).toBe('sm');
  });

  it('Select: style goes on the wrapper, not on the select', () => {
    render(createElement(Select, { style: { marginTop: '3px' } }, OPTION));
    const select = container.querySelector('select')!;
    expect(select.parentElement!.style.marginTop).toBe('3px');
    expect(select.style.marginTop).toBe('');
  });

  it('Select: data-disabled on the wrapper only while disabled', () => {
    render(createElement(Select, { disabled: true }, OPTION));
    expect(container.querySelector('select')!.parentElement!.dataset.disabled).toBe('true');
    render(createElement(Select, {}, OPTION));
    expect(container.querySelector('select')!.parentElement!.hasAttribute('data-disabled')).toBe(false);
  });
});

describe('Checkbox', () => {
  it('wraps the input in a label with the label text', () => {
    render(createElement(Checkbox, { label: 'Remember' }));
    const label = container.querySelector('label')!;
    expect(label.textContent).toBe('Remember');
    expect(label.querySelector('input')!.type).toBe('checkbox');
  });

  it('renders the hint under the label', () => {
    render(createElement(Checkbox, { label: 'Remember', hint: 'Keeps it' }));
    const label = container.querySelector('label')!;
    expect(label.textContent).toBe('RememberKeeps it');
  });

  it('works with aria-label only: no text node', () => {
    render(createElement(Checkbox, { 'aria-label': 'Viewed' }));
    const label = container.querySelector('label')!;
    expect(label.textContent).toBe('');
    expect(label.querySelector('input')!.getAttribute('aria-label')).toBe('Viewed');
  });

  it('marks a row with text (label or hint) and not an aria-label-only one', () => {
    render(createElement(Checkbox, { label: 'L' }));
    expect(container.querySelector('label')!.dataset.text).toBe('true');
    render(createElement(Checkbox, { hint: 'H' }));
    expect(container.querySelector('label')!.dataset.text).toBe('true');
    render(createElement(Checkbox, { 'aria-label': 'A' }));
    expect(container.querySelector('label')!.hasAttribute('data-text')).toBe(false);
  });

  it('points aria-describedby at the hint, after a caller aria-describedby', () => {
    render(createElement(Checkbox, { label: 'L', hint: 'Hint text' }));
    let input = container.querySelector('input')!;
    const hint = container.querySelector('label span span:last-child')!;
    expect(hint.textContent).toBe('Hint text');
    expect(hint.id).not.toBe('');
    expect(input.getAttribute('aria-describedby')).toBe(hint.id);
    render(createElement(Checkbox, { label: 'L', hint: 'Hint text', 'aria-describedby': 'outer' }));
    input = container.querySelector('input')!;
    const id = container.querySelector('label span span:last-child')!.id;
    expect(input.getAttribute('aria-describedby')).toBe(`outer ${id}`);
  });

  it('leaves a caller aria-describedby alone without a hint, and sets none at all', () => {
    render(createElement(Checkbox, { label: 'L', 'aria-describedby': 'outer' }));
    expect(container.querySelector('input')!.getAttribute('aria-describedby')).toBe('outer');
    render(createElement(Checkbox, { label: 'L' }));
    expect(container.querySelector('input')!.hasAttribute('aria-describedby')).toBe(false);
  });

  it('names the input by the label text only, and describes it by the hint', () => {
    render(createElement(Checkbox, { label: 'Label text', hint: 'Hint text' }));
    const input = container.querySelector('input')!;
    const name = document.getElementById(input.getAttribute('aria-labelledby')!)!;
    expect(name.textContent).toBe('Label text');
    expect(container.querySelector('label')!.textContent).toBe('Label textHint text');
  });

  it('does not name the input by the label when the caller gives an aria-label', () => {
    render(createElement(Checkbox, { label: 'L', 'aria-label': 'Custom' }));
    const input = container.querySelector('input')!;
    expect(input.hasAttribute('aria-labelledby')).toBe(false);
    expect(input.getAttribute('aria-label')).toBe('Custom');
  });

  it('prefers a caller aria-labelledby, and sets none without a label', () => {
    render(createElement(Checkbox, { label: 'L', 'aria-labelledby': 'outer' }));
    expect(container.querySelector('input')!.getAttribute('aria-labelledby')).toBe('outer');
    render(createElement(Checkbox, { 'aria-label': 'A' }));
    expect(container.querySelector('input')!.hasAttribute('aria-labelledby')).toBe(false);
    render(createElement(Checkbox, { hint: 'H' }));
    expect(container.querySelector('input')!.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('size is the label data-size (md by default)', () => {
    render(createElement(Checkbox, {}));
    expect(container.querySelector('label')!.dataset.size).toBe('md');
    render(createElement(Checkbox, { size: 'sm' }));
    expect(container.querySelector('label')!.dataset.size).toBe('sm');
  });

  it('disabled goes on the input and data-disabled on the label', () => {
    render(createElement(Checkbox, { disabled: true }));
    const label = container.querySelector('label')!;
    expect(label.querySelector('input')!.disabled).toBe(true);
    expect(label.dataset.disabled).toBe('true');
    render(createElement(Checkbox, {}));
    expect(container.querySelector('label')!.hasAttribute('data-disabled')).toBe(false);
  });

  it('className and style go on the label, not on the input', () => {
    render(createElement(Checkbox, { className: 'outer', style: { marginTop: '3px' } }));
    const label = container.querySelector('label')!;
    const input = label.querySelector('input')!;
    expect(label.classList.contains('outer')).toBe(true);
    expect(label.style.marginTop).toBe('3px');
    expect(input.classList.contains('outer')).toBe(false);
    expect(input.style.marginTop).toBe('');
  });
});
