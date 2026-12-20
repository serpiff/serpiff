import { describe, expect, it } from 'vitest';

import { labelColors } from './labelColor';

describe('labelColors', () => {
  it('uses dark text on a light background and white on a dark one', () => {
    expect(labelColors('FFFFFF')).toEqual({ background: '#ffffff', color: '#1f2328' });
    expect(labelColors('fbca04')?.color).toBe('#1f2328'); // yellow
    expect(labelColors('0e8a16')?.color).toBe('#ffffff'); // green
    expect(labelColors('000000')?.color).toBe('#ffffff');
    expect(labelColors('d73a4a')?.color).toBe('#ffffff'); // red
  });
  it('returns null for what is not 6 hex digits', () => {
    for (const c of ['', 'fff', '#ffffff', 'gggggg', 'fffffff']) expect(labelColors(c)).toBeNull();
  });
});
