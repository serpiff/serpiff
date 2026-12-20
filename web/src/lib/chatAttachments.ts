// What the Claude chat attaches (docs/design.md §63): which kind a file is, the limits, and reading
// a file into the form `send` carries. The decisions are pure and tested; only `readAttachment`
// touches a `File` (and `chatThumbnail.ts` the canvas).

import type { T } from '../i18n';
import { makeThumbnail } from './chatThumbnail';

export type AttachmentKind = 'image' | 'pdf' | 'text';

// The server's limits (crates/server's chat attachments, all 1024-based); the dictionary's "20MB" etc. are these.
export const MAX_IMAGE_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_BYTES = 512 * 1024;
export const MAX_ATTACHMENTS = 20;
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
/** One WebSocket message may be this big: the same value as `MAX_MESSAGE_BYTES` of
 * `crates/server/src/routes/claude_chat.rs` (48 MiB). Past it the server drops the connection. */
export const MAX_MESSAGE_BYTES = 48 * 1024 * 1024;
/** What is kept back from it for the JSON around the contents. */
const MESSAGE_MARGIN_BYTES = 1024 * 1024;
/** The wording of the limits in the dictionary (`{limit}`). */
const LIMIT_IMAGE_PDF = '20MB';
const LIMIT_TEXT = '512KB';

/** An attachment as the screen shows it: a bubble's, the composer's row, or one from the history
 * (`name`, `size` and `thumbnail` can be `null` there). */
export interface AttachmentView {
  name: string | null;
  kind: AttachmentKind;
  size: number | null;
  thumbnail: string | null;
}

/** An attachment read from a file, ready to send. */
export interface ChatAttachment extends AttachmentView {
  name: string;
  size: number;
  media_type: string;
  /** base64 of the file's bytes. */
  data: string;
}

/** What `send` carries per attachment. */
export interface WireAttachment {
  name: string;
  media_type: string;
  data: string;
  thumbnail?: string;
}

export function toWireAttachment(a: ChatAttachment): WireAttachment {
  return { name: a.name, media_type: a.media_type, data: a.data, ...(a.thumbnail !== null ? { thumbnail: a.thumbnail } : {}) };
}

export function toView(a: ChatAttachment): AttachmentView {
  return { name: a.name, kind: a.kind, size: a.size, thumbnail: a.thumbnail };
}

const IMAGE_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heic',
};
const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic']);

export type FileClass = { kind: 'image'; mediaType: string } | { kind: 'pdf'; mediaType: string } | { kind: 'text'; mediaType: string };

/** The kind of a file from its extension and `File.type`. Anything that is not an image of the five
 * or a PDF is a text candidate (`kind: 'text'`); `readsAsText` then decides. */
export function classifyFile(name: string, type: string): FileClass {
  const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  const lower = type.toLowerCase();
  if (lower === 'application/pdf' || ext === 'pdf') return { kind: 'pdf', mediaType: 'application/pdf' };
  if (lower === 'image/heif') return { kind: 'image', mediaType: 'image/heic' };
  if (IMAGE_TYPES.has(lower)) return { kind: 'image', mediaType: lower };
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return { kind: 'image', mediaType: 'image/jpeg' };
  const byExt = IMAGE_BY_EXT[ext];
  if (byExt !== undefined) return { kind: 'image', mediaType: byExt };
  return { kind: 'text', mediaType: 'text/plain' };
}

/** Whether `bytes` are text we send: valid UTF-8 and no NUL. */
export function readsAsText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Whether the start of a file (`bytes`, cut anywhere) is text: no NUL, and UTF-8 that is sound apart
 * from a character cut off at the very end. */
export function prefixReadsAsText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  for (let cut = 0; cut <= 3 && cut <= bytes.length; cut += 1) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - cut));
      return true;
    } catch {
      // try again without one more trailing byte
    }
  }
  return false;
}

/** Why a file was turned away (shown as one line under the row until the next attach / send / remove). */
export type AttachRefusal =
  | { code: 'too_large'; name: string; kind: AttachmentKind }
  | { code: 'unsupported'; name: string }
  | { code: 'too_many' }
  | { code: 'total' }
  | { code: 'message_size' };

export function maxBytesOf(kind: AttachmentKind): number {
  return kind === 'text' ? MAX_TEXT_BYTES : MAX_IMAGE_PDF_BYTES;
}

/** The limits a file meets before it is read: its own size, the count, the sum. `current` is what
 * is already attached (and accepted earlier in the same drop). */
export function checkLimits(
  file: { name: string; kind: AttachmentKind; size: number },
  current: { count: number; bytes: number },
): AttachRefusal | null {
  // An empty text file is fine (the API takes it); an empty image or PDF is not a file.
  if (file.size === 0 && file.kind !== 'text') return { code: 'unsupported', name: file.name };
  if (file.size > maxBytesOf(file.kind)) return { code: 'too_large', name: file.name, kind: file.kind };
  if (current.count >= MAX_ATTACHMENTS) return { code: 'too_many' };
  if (current.bytes + file.size > MAX_TOTAL_BYTES) return { code: 'total' };
  return null;
}

/** The limits on a whole message (what is attached, restored queue and all): the count and the sum. */
export function checkSet(list: readonly { size: number }[]): AttachRefusal | null {
  if (list.length > MAX_ATTACHMENTS) return { code: 'too_many' };
  if (list.reduce((sum, a) => sum + a.size, 0) > MAX_TOTAL_BYTES) return { code: 'total' };
  return null;
}

/** Whether the `send` for this text and these attachments would pass the WebSocket's limit. The size
 * is an upper estimate (a character is at most 3 bytes in UTF-8; base64 is ASCII) so the long
 * contents are not encoded to measure. */
export function checkMessageSize(text: string, list: readonly ChatAttachment[]): AttachRefusal | null {
  let bytes = text.length * 3;
  for (const a of list) bytes += a.data.length + (a.thumbnail?.length ?? 0) + a.name.length * 3 + a.media_type.length + 128;
  return bytes > MAX_MESSAGE_BYTES - MESSAGE_MARGIN_BYTES ? { code: 'message_size' } : null;
}

export function refusalMessage(r: AttachRefusal, t: T): string {
  switch (r.code) {
    case 'too_large':
      return t('claudeChat.attach.tooLarge', { name: r.name, limit: r.kind === 'text' ? LIMIT_TEXT : LIMIT_IMAGE_PDF });
    case 'unsupported':
      return t('claudeChat.attach.unsupported', { name: r.name });
    case 'too_many':
      return t('claudeChat.attach.tooMany', { max: String(MAX_ATTACHMENTS) });
    case 'total':
      return t('claudeChat.attach.total', { limit: '30MB' });
    case 'message_size':
      return t('claudeChat.attach.messageSize', { limit: '47MB' });
  }
}

/** The base64 part of a data URL. An empty Blob gives `data:` with no comma: that is no bytes, `''`. */
export function base64FromDataUrl(url: string): string {
  const comma = url.indexOf(',');
  return comma < 0 ? '' : url.slice(comma + 1);
}

/** base64 of a file's bytes, read off the main thread (`readAsDataURL`). */
export function fileToBase64(file: Blob): Promise<string> {
  if (file.size === 0) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onabort = () => reject(new Error('read aborted'));
    reader.onload = () => resolve(base64FromDataUrl(typeof reader.result === 'string' ? reader.result : ''));
    reader.readAsDataURL(file);
  });
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};

/** The name for a file that has none (a pasted image): `image.png`, from its media type. */
export function defaultName(cls: FileClass): string {
  const ext = EXT_BY_TYPE[cls.mediaType] ?? 'txt';
  return `${cls.kind === 'image' ? 'image' : 'file'}.${ext}`;
}

export interface AddResult {
  added: ChatAttachment[];
  /** The first refusal (one line is shown). */
  refusal: AttachRefusal | null;
}

/** Reads `files` in order against what is already attached: those that pass are returned, the first refusal is reported. */
export async function readAttachments(files: readonly File[], existing: readonly { size: number }[]): Promise<AddResult> {
  const added: ChatAttachment[] = [];
  let refusal: AttachRefusal | null = null;
  let count = existing.length;
  let bytes = existing.reduce((sum, a) => sum + a.size, 0);
  for (const file of files) {
    const cls = classifyFile(file.name, file.type);
    const name = file.name === '' ? defaultName(cls) : file.name;
    try {
      let limit = checkLimits({ name, kind: cls.kind, size: file.size }, { count, bytes });
      if (limit?.code === 'too_large' && cls.kind === 'text') {
        // Too big to be text we take: but a binary file is "not a kind", not "too large".
        const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
        if (!prefixReadsAsText(head)) limit = { code: 'unsupported', name };
      }
      if (limit !== null) {
        refusal ??= limit;
        continue;
      }
      if (cls.kind === 'text' && !readsAsText(new Uint8Array(await file.arrayBuffer()))) {
        refusal ??= { code: 'unsupported', name };
        continue;
      }
      const data = await fileToBase64(file);
      const thumbnail = cls.kind === 'image' ? await makeThumbnail(file) : null;
      added.push({ name, kind: cls.kind, size: file.size, media_type: cls.mediaType, data, thumbnail });
      count += 1;
      bytes += file.size;
    } catch {
      // a file the browser could not read: not a thing we can attach
      refusal ??= { code: 'unsupported', name };
    }
  }
  return { added, refusal };
}
