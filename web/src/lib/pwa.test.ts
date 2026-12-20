import { describe, expect, it } from 'vitest';

import { isIos, isIosTab, isStandalone } from './pwa';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';

describe('isIos', () => {
  it('is true for iPhone, iPad and iPod', () => {
    expect(isIos({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)', maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)', maxTouchPoints: 5 })).toBe(true);
  });

  it('is true for Chrome on iOS (CriOS)', () => {
    expect(isIos({ userAgent: IPHONE_CHROME, maxTouchPoints: 5 })).toBe(true);
  });

  it('is true for iPadOS naming itself a Mac, with touch points', () => {
    expect(isIos({ userAgent: MAC, maxTouchPoints: 5 })).toBe(true);
  });

  it('is false for a Mac without a touch screen, and for Android', () => {
    expect(isIos({ userAgent: MAC, maxTouchPoints: 0 })).toBe(false);
    expect(isIos({ userAgent: ANDROID, maxTouchPoints: 5 })).toBe(false);
  });
});

describe('isStandalone', () => {
  const media = (matches: boolean) => () => ({ matches });
  it('follows the display-mode media query', () => {
    expect(isStandalone(media(true), {})).toBe(true);
    expect(isStandalone(media(false), {})).toBe(false);
  });

  it('follows navigator.standalone (iOS)', () => {
    expect(isStandalone(media(false), { standalone: true })).toBe(true);
    expect(isStandalone(media(false), { standalone: false })).toBe(false);
  });
});

describe('isIosTab', () => {
  it('is iOS and not standalone', () => {
    const iphone = { userAgent: IPHONE, maxTouchPoints: 5 };
    expect(isIosTab(iphone, false)).toBe(true);
    expect(isIosTab(iphone, true)).toBe(false);
    const chrome = { userAgent: IPHONE_CHROME, maxTouchPoints: 5 };
    expect(isIosTab(chrome, false)).toBe(true);
    expect(isIosTab(chrome, true)).toBe(false);
    expect(isIosTab({ userAgent: ANDROID, maxTouchPoints: 5 }, false)).toBe(false);
  });
});
