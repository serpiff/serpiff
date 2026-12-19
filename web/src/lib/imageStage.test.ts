import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  clampPercent,
  maxStageSize,
  nextSwipePercent,
  normalizeImageDims,
  stageFailureNote,
  stageLayerPercent,
} from './imageStage';

describe('maxStageSize', () => {
  it('takes the larger width and larger height of the two sides', () => {
    expect(maxStageSize({ width: 100, height: 200 }, { width: 300, height: 50 })).toEqual({
      width: 300,
      height: 200,
    });
  });

  it('is null while neither side is known yet', () => {
    expect(maxStageSize(null, null)).toBeNull();
  });

  it('uses whichever side is known when the other is still null (loading or failed)', () => {
    expect(maxStageSize({ width: 100, height: 200 }, null)).toEqual({ width: 100, height: 200 });
    expect(maxStageSize(null, { width: 300, height: 50 })).toEqual({ width: 300, height: 50 });
  });

  // review fix n-b
  it('falls back to the default 300×150 object size for a sizeless (0×0) side', () => {
    expect(maxStageSize({ width: 0, height: 0 }, null)).toEqual({ width: 300, height: 150 });
    expect(maxStageSize(null, { width: 0, height: 0 })).toEqual({ width: 300, height: 150 });
    expect(maxStageSize({ width: 0, height: 0 }, { width: 0, height: 0 })).toEqual({ width: 300, height: 150 });
  });

  it('lets a real side win over a sizeless (0×0) one when it is bigger than the default', () => {
    expect(maxStageSize({ width: 0, height: 0 }, { width: 500, height: 400 })).toEqual({ width: 500, height: 400 });
  });

  it('still uses the default size when the real side is smaller than it', () => {
    expect(maxStageSize({ width: 0, height: 0 }, { width: 50, height: 20 })).toEqual({ width: 300, height: 150 });
  });

  it('treats only ONE zero axis (not both) the same as fully sizeless', () => {
    expect(maxStageSize({ width: 0, height: 50 }, null)).toEqual({ width: 300, height: 150 });
    expect(maxStageSize({ width: 50, height: 0 }, null)).toEqual({ width: 300, height: 150 });
  });
});

describe('normalizeImageDims', () => {
  it('passes through a real, non-zero size unchanged', () => {
    expect(normalizeImageDims({ width: 100, height: 200 })).toEqual({ width: 100, height: 200 });
  });

  it('substitutes the default 300×150 for a zero width or height', () => {
    expect(normalizeImageDims({ width: 0, height: 0 })).toEqual({ width: 300, height: 150 });
    expect(normalizeImageDims({ width: 0, height: 50 })).toEqual({ width: 300, height: 150 });
    expect(normalizeImageDims({ width: 50, height: 0 })).toEqual({ width: 300, height: 150 });
  });
});

describe('stageLayerPercent', () => {
  it('is 100/100 for an image that matches the stage exactly', () => {
    expect(stageLayerPercent({ width: 200, height: 100 }, { width: 200, height: 100 })).toEqual({
      widthPct: 100,
      heightPct: 100,
    });
  });

  it('is proportionally smaller than 100 for an image smaller than the stage', () => {
    expect(stageLayerPercent({ width: 100, height: 100 }, { width: 200, height: 100 })).toEqual({
      widthPct: 50,
      heightPct: 100,
    });
  });

  it('is 0/0 for a zero-area stage', () => {
    expect(stageLayerPercent({ width: 100, height: 100 }, { width: 0, height: 0 })).toEqual({
      widthPct: 0,
      heightPct: 0,
    });
  });
});

describe('clampPercent', () => {
  it('passes through an in-range value', () => {
    expect(clampPercent(42)).toBe(42);
  });

  it('clamps below 0 and above 100', () => {
    expect(clampPercent(-10)).toBe(0);
    expect(clampPercent(110)).toBe(100);
  });

  it('falls back to 0 for non-finite input', () => {
    expect(clampPercent(NaN)).toBe(0);
    expect(clampPercent(Infinity)).toBe(0);
  });
});

describe('nextSwipePercent', () => {
  it('steps left/right by the keyboard step, clamped', () => {
    expect(nextSwipePercent(50, 'ArrowLeft')).toBe(45);
    expect(nextSwipePercent(50, 'ArrowRight')).toBe(55);
    expect(nextSwipePercent(2, 'ArrowLeft')).toBe(0);
    expect(nextSwipePercent(98, 'ArrowRight')).toBe(100);
  });

  it('jumps to 0/100 on Home/End regardless of the current position', () => {
    expect(nextSwipePercent(50, 'Home')).toBe(0);
    expect(nextSwipePercent(50, 'End')).toBe(100);
  });

  it('is null for a key Swipe does not handle', () => {
    expect(nextSwipePercent(50, 'Tab')).toBeNull();
    expect(nextSwipePercent(50, 'a')).toBeNull();
  });
});

describe('stageFailureNote', () => {
  it('is null when neither side failed', () => {
    expect(stageFailureNote(false, false, translator('en'))).toBeNull();
  });

  it('names the one side that failed', () => {
    expect(stageFailureNote(true, false, translator('en'))).toBe('Before failed to load');
    expect(stageFailureNote(false, true, translator('en'))).toBe('After failed to load');
  });

  it('says both when both sides failed', () => {
    expect(stageFailureNote(true, true, translator('en'))).toBe('Before and After both failed to load');
  });
});
