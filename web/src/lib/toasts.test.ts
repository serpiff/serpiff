import { describe, expect, it } from 'vitest';

import { addToast, type Toast, type ToastTone } from './toasts';

function toast(id: number, text = `toast ${id}`, tone: ToastTone = 'info'): Toast {
  return { id, text, tone };
}

function dangerToast(id: number): Toast {
  return toast(id, `toast ${id}`, 'danger');
}

describe('addToast', () => {
  it('appends when under the cap', () => {
    const result = addToast([toast(1), toast(2)], toast(3), 3);
    expect(result).toEqual([toast(1), toast(2), toast(3)]);
  });

  it('drops the oldest entry once over the cap', () => {
    const result = addToast([toast(1), toast(2), toast(3)], toast(4), 3);
    expect(result).toEqual([toast(2), toast(3), toast(4)]);
  });

  it('never drops the just-pushed toast, even with a cap of 1', () => {
    const result = addToast([toast(1), toast(2)], toast(3), 1);
    expect(result).toEqual([toast(3)]);
  });

  it('defaults to MAX_TOASTS (3) when no cap is given', () => {
    const result = addToast([toast(1), toast(2), toast(3)], toast(4));
    expect(result).toHaveLength(3);
    expect(result.map((t) => t.id)).toEqual([2, 3, 4]);
  });

  it('does not mutate the input array', () => {
    const original = [toast(1)];
    addToast(original, toast(2));
    expect(original).toEqual([toast(1)]);
  });

  it('drops the oldest info toast before touching an older danger toast', () => {
    const result = addToast([dangerToast(1), toast(2), toast(3)], toast(4), 3);
    expect(result.map((t) => t.id)).toEqual([1, 3, 4]);
  });

  it('drops the oldest danger toast once no info toast is left to drop', () => {
    const result = addToast([dangerToast(1), dangerToast(2), dangerToast(3)], dangerToast(4), 3);
    expect(result.map((t) => t.id)).toEqual([2, 3, 4]);
  });
});
