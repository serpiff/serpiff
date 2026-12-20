// The small picture of an attached image (docs/design.md §63 "縮小画像"): the long side 160px, a JPEG
// data URL the server keeps for the bubble. An image the browser cannot draw (HEIC, say) has none.

const LONG_SIDE = 160;
/** The server drops a thumbnail over 64 KiB. */
const MAX_THUMBNAIL_CHARS = 64 * 1024;
const QUALITIES = [0.8, 0.6, 0.4];

export async function makeThumbnail(file: Blob): Promise<string | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, LONG_SIDE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      if (ctx === null) return null;
      // JPEG has no alpha: a transparent PNG would turn black.
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const q of QUALITIES) {
        const url = canvas.toDataURL('image/jpeg', q);
        if (url.startsWith('data:image/jpeg') && url.length <= MAX_THUMBNAIL_CHARS) return url;
      }
      return null;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
