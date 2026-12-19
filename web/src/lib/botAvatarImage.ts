// A bot's own image (docs/design.md §88 「画面」): the middle square of what was chosen, as a 128px PNG. Like `chatThumbnail.ts`, the browser
// decodes (`createImageBitmap`) and draws (canvas); the server does not look inside the image.

/** The side of the PNG put to the server. */
export const BOT_AVATAR_SIDE = 128;
/** The server refuses a larger body (256 KiB); a 128px PNG does not come near it. */
export const BOT_AVATAR_MAX_BYTES = 256 * 1024;

export type BotAvatarImageResult = { ok: true; png: Blob } | { ok: false; reason: 'decode' | 'too_big' };

export async function makeBotAvatarImage(file: Blob): Promise<BotAvatarImageResult> {
  try {
    if (typeof createImageBitmap !== 'function') return { ok: false, reason: 'decode' };
    const bitmap = await createImageBitmap(file);
    try {
      const side = Math.min(bitmap.width, bitmap.height);
      if (side <= 0) return { ok: false, reason: 'decode' };
      const canvas = document.createElement('canvas');
      canvas.width = BOT_AVATAR_SIDE;
      canvas.height = BOT_AVATAR_SIDE;
      const ctx = canvas.getContext('2d');
      if (ctx === null) return { ok: false, reason: 'decode' };
      ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, BOT_AVATAR_SIDE, BOT_AVATAR_SIDE);
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (png === null) return { ok: false, reason: 'decode' };
      return png.size > BOT_AVATAR_MAX_BYTES ? { ok: false, reason: 'too_big' } : { ok: true, png };
    } finally {
      bitmap.close();
    }
  } catch {
    return { ok: false, reason: 'decode' };
  }
}
