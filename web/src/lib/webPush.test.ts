import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import { capturePrFromUrl, devicePushLabel, parsePrParam, pushBlock, reconcileAction, subscriptionBody, testFailureText, urlBase64ToUint8Array } from './webPush';
import type { PushCapabilities } from './webPush';

const en = translator('en');
const ja = translator('ja');

afterEach(() => vi.unstubAllGlobals());

describe('urlBase64ToUint8Array', () => {
  it('decodes base64url without padding', () => {
    expect([...urlBase64ToUint8Array('AQID')]).toEqual([1, 2, 3]);
    expect([...urlBase64ToUint8Array('-_8')]).toEqual([251, 255]);
    expect([...urlBase64ToUint8Array('AQI')]).toEqual([1, 2]);
  });

  it('gives the 65 bytes of an uncompressed P-256 point', () => {
    const key = btoa(String.fromCharCode(4, ...new Array<number>(64).fill(7))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const bytes = urlBase64ToUint8Array(key);
    expect(bytes).toHaveLength(65);
    expect(bytes[0]).toBe(4);
  });
});

const caps = (over: Partial<PushCapabilities> = {}): PushCapabilities => ({
  hasPushManager: true,
  hasNotification: true,
  hasServiceWorker: true,
  iosTab: false,
  permission: 'default',
  ...over,
});

describe('pushBlock', () => {
  it('offers the switch when the browser can', () => {
    expect(pushBlock(caps())).toBeNull();
    expect(pushBlock(caps({ permission: 'granted' }))).toBeNull();
  });

  it('asks for the home screen in an iOS tab, and says unsupported for a browser lacking the pieces', () => {
    expect(pushBlock(caps({ iosTab: true }))).toBe('needsHomeScreen');
    expect(pushBlock(caps({ iosTab: true, hasPushManager: false }))).toBe('needsHomeScreen');
    expect(pushBlock(caps({ hasPushManager: false }))).toBe('unsupported');
    expect(pushBlock(caps({ hasNotification: false, permission: undefined }))).toBe('unsupported');
    expect(pushBlock(caps({ hasServiceWorker: false }))).toBe('unsupported');
  });

  it('says denied when the permission was refused', () => {
    expect(pushBlock(caps({ permission: 'denied' }))).toBe('denied');
  });
});

describe('reconcileAction', () => {
  it('takes the browser as the truth', () => {
    expect(reconcileAction(true, true)).toBe('none');
    expect(reconcileAction(false, false)).toBe('none');
    expect(reconcileAction(true, false)).toBe('put');
    expect(reconcileAction(false, true)).toBe('delete');
  });

  it('does not put back what the delivery service dropped (404 / 410)', () => {
    expect(reconcileAction(true, false, '410 expired')).toBe('expired');
    expect(reconcileAction(true, false, '404 not found')).toBe('expired');
    expect(reconcileAction(true, false, '503 busy')).toBe('put');
    expect(reconcileAction(true, false, 'error timed out')).toBe('put');
    expect(reconcileAction(true, false, null)).toBe('put');
    expect(reconcileAction(false, true, '410 expired')).toBe('delete');
  });
});

describe('subscriptionBody', () => {
  it('keeps the endpoint and the keys', () => {
    expect(subscriptionBody({ endpoint: 'https://web.push.apple.com/x', expirationTime: null, keys: { p256dh: 'a', auth: 'b' } })).toEqual({
      endpoint: 'https://web.push.apple.com/x',
      expirationTime: null,
      keys: { p256dh: 'a', auth: 'b' },
    });
  });

  it('is null without keys or an endpoint', () => {
    expect(subscriptionBody({ endpoint: 'https://x' })).toBeNull();
    expect(subscriptionBody({ keys: { p256dh: 'a', auth: 'b' } })).toBeNull();
  });
});

describe('testFailureText', () => {
  const failed = (data: unknown) => new ApiError(502, 'the delivery service answered 410', undefined, undefined, undefined, undefined, 'push_failed', undefined, undefined, undefined, undefined, data);

  it('shows the status and the start of the body', () => {
    expect(testFailureText(failed({ status: 410, body: 'x'.repeat(300) }), en)).toBe(`Failed: the delivery service answered 410: ${'x'.repeat(120)}`);
    expect(testFailureText(failed({ status: 403, body: '' }), ja)).toBe('失敗しました。配信サービスの答え: 403');
  });

  it('says so when nothing answered', () => {
    expect(testFailureText(failed({ status: null, body: 'dns' }), en)).toBe('Failed: could not reach the delivery service.');
  });

  it('reads other failures by their message', () => {
    expect(testFailureText(new ApiError(500, 'boom'), en)).toBe('Failed (boom)');
    expect(testFailureText(new Error('offline'), ja)).toBe('失敗しました（offline）');
  });
});

describe('devicePushLabel', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  it('says on or off', () => {
    expect(devicePushLabel({ subscribed: true, error: null, error_at: null }, ja, now)).toEqual({ text: '通知: オン', title: undefined });
    expect(devicePushLabel({ subscribed: false, error: null, error_at: null }, en, now).text).toBe('Notifications: off');
  });

  it('shows the error status, with the sentence and the time in the title', () => {
    const label = devicePushLabel({ subscribed: false, error: '410 expired', error_at: '2026-12-03T11:00:00Z' }, ja, now);
    expect(label.text).toBe('通知: エラー 410');
    expect(label.title).toContain('410 expired');
  });

  it('has no status when nothing answered', () => {
    expect(devicePushLabel({ subscribed: true, error: 'error timed out', error_at: null }, ja, now)).toEqual({ text: '通知: エラー 応答なし', title: 'error timed out' });
  });
});

describe('parsePrParam', () => {
  it('accepts a GitHub PR URL only', () => {
    expect(parsePrParam('https://github.com/noi/serpiff/pull/12')).toBe('https://github.com/noi/serpiff/pull/12');
    expect(parsePrParam(null)).toBeNull();
    expect(parsePrParam('12')).toBeNull();
    expect(parsePrParam('https://example.com/a')).toBeNull();
    expect(parsePrParam('')).toBeNull();
  });
});

describe('capturePrFromUrl', () => {
  function stub(href: string) {
    const replaceState = vi.fn();
    vi.stubGlobal('location', { href });
    vi.stubGlobal('history', { state: null, replaceState });
    return replaceState;
  }

  it('returns the URL and takes `pr` off the address, keeping the rest', () => {
    const replaceState = stub(`http://x/?a=1&pr=${encodeURIComponent('https://github.com/o/n/pull/3')}#h`);
    expect(capturePrFromUrl(true)).toBe('https://github.com/o/n/pull/3');
    const url = new URL((replaceState.mock.calls[0] as [unknown, unknown, string])[2]);
    expect(url.searchParams.has('pr')).toBe(false);
    expect(url.searchParams.get('a')).toBe('1');
    expect(url.hash).toBe('#h');
  });

  it('removes it but ignores it when the page is not the phone\'s', () => {
    const replaceState = stub(`http://x/?pr=${encodeURIComponent('https://github.com/o/n/pull/3')}`);
    expect(capturePrFromUrl(false)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('removes a malformed value and returns null', () => {
    const replaceState = stub('http://x/?pr=nonsense%20text');
    expect(capturePrFromUrl(true)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('does nothing without `pr`', () => {
    const replaceState = stub('http://x/?a=1');
    expect(capturePrFromUrl(true)).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
