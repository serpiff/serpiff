// @vitest-environment happy-dom
//
// The crop of a bot's own image (docs/design.md §88): the middle square at 128px as a PNG, and the ways it is refused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOT_AVATAR_MAX_BYTES, BOT_AVATAR_SIDE, makeBotAvatarImage } from './botAvatarImage';

const close = vi.fn();
const drawImage = vi.fn();
let blob: Blob | null;
const canvas = { width: 0, height: 0, getContext: vi.fn(), toBlob: vi.fn() };

beforeEach(() => {
  close.mockReset();
  drawImage.mockReset();
  blob = new Blob(['png'], { type: 'image/png' });
  canvas.width = 0;
  canvas.height = 0;
  canvas.getContext.mockReset().mockReturnValue({ drawImage });
  canvas.toBlob.mockReset().mockImplementation((cb: (b: Blob | null) => void) => cb(blob));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 400, height: 200, close })));
  vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('makeBotAvatarImage', () => {
  it('cuts the middle square of a wide image into a 128px PNG and closes the bitmap', async () => {
    const result = await makeBotAvatarImage(new Blob(['x']));
    expect(result).toEqual({ ok: true, png: blob });
    expect([canvas.width, canvas.height]).toEqual([BOT_AVATAR_SIDE, BOT_AVATAR_SIDE]);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 100, 0, 200, 200, 0, 0, BOT_AVATAR_SIDE, BOT_AVATAR_SIDE);
    expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('cuts the middle of a tall image', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 100, height: 300, close })));
    await makeBotAvatarImage(new Blob(['x']));
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 100, 100, 100, 0, 0, BOT_AVATAR_SIDE, BOT_AVATAR_SIDE);
  });

  it('is refused as unreadable when the image cannot be decoded', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => Promise.reject(new Error('HEIC'))));
    expect(await makeBotAvatarImage(new Blob(['x']))).toEqual({ ok: false, reason: 'decode' });
  });

  it('is refused as unreadable without createImageBitmap', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    expect(await makeBotAvatarImage(new Blob(['x']))).toEqual({ ok: false, reason: 'decode' });
  });

  it('closes the bitmap and refuses when toBlob gives nothing', async () => {
    blob = null;
    expect(await makeBotAvatarImage(new Blob(['x']))).toEqual({ ok: false, reason: 'decode' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('is refused as too big over 256 KiB', async () => {
    blob = new Blob([new Uint8Array(BOT_AVATAR_MAX_BYTES + 1)], { type: 'image/png' });
    expect(await makeBotAvatarImage(new Blob(['x']))).toEqual({ ok: false, reason: 'too_big' });
  });

  it('is refused when the canvas has no 2d context', async () => {
    canvas.getContext.mockReturnValue(null);
    expect(await makeBotAvatarImage(new Blob(['x']))).toEqual({ ok: false, reason: 'decode' });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
