// @vitest-environment happy-dom
// The chat's attachment rules (docs/design.md §63): the kind of a file, the limits, and reading files in.

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  type ChatAttachment,
  base64FromDataUrl,
  checkLimits,
  checkMessageSize,
  checkSet,
  defaultName,
  prefixReadsAsText,
  classifyFile,
  MAX_ATTACHMENTS,
  MAX_IMAGE_PDF_BYTES,
  MAX_TEXT_BYTES,
  MAX_TOTAL_BYTES,
  readAttachments,
  readsAsText,
  refusalMessage,
  toWireAttachment,
} from './chatAttachments';

describe('classifyFile', () => {
  it('tells the five images, PDF and text candidates by type or extension', () => {
    expect(classifyFile('a.PNG', '')).toEqual({ kind: 'image', mediaType: 'image/png' });
    expect(classifyFile('a', 'image/jpeg')).toEqual({ kind: 'image', mediaType: 'image/jpeg' });
    expect(classifyFile('a.jpg', 'application/octet-stream')).toEqual({ kind: 'image', mediaType: 'image/jpeg' });
    expect(classifyFile('a.gif', '').mediaType).toBe('image/gif');
    expect(classifyFile('a.webp', '').mediaType).toBe('image/webp');
    expect(classifyFile('a.heic', '').mediaType).toBe('image/heic');
    expect(classifyFile('a.heif', '').mediaType).toBe('image/heic');
    expect(classifyFile('spec.pdf', '')).toEqual({ kind: 'pdf', mediaType: 'application/pdf' });
    expect(classifyFile('x', 'application/pdf').kind).toBe('pdf');
    expect(classifyFile('notes.txt', 'text/plain')).toEqual({ kind: 'text', mediaType: 'text/plain' });
    expect(classifyFile('Makefile', '')).toEqual({ kind: 'text', mediaType: 'text/plain' });
    expect(classifyFile('a.svg', 'image/svg+xml').kind).toBe('text');
  });
});

describe('readsAsText', () => {
  it('accepts UTF-8 and refuses a NUL or broken bytes', () => {
    expect(readsAsText(new TextEncoder().encode('日本語 ok'))).toBe(true);
    expect(readsAsText(new Uint8Array([]))).toBe(true);
    expect(readsAsText(new Uint8Array([0x61, 0]))).toBe(false);
    expect(readsAsText(new Uint8Array([0xff, 0xfe, 0x41]))).toBe(false);
  });
});

describe('prefixReadsAsText', () => {
  it('forgives a character cut at the end, not a NUL or a broken middle', () => {
    const cut = new TextEncoder().encode('日本語').subarray(0, 7); // the last character cut after one byte
    expect(prefixReadsAsText(cut)).toBe(true);
    expect(prefixReadsAsText(new Uint8Array([0x61, 0xff, 0x61, 0x61, 0x61]))).toBe(false);
    expect(prefixReadsAsText(new Uint8Array([0x61, 0]))).toBe(false);
  });
});

describe('checkMessageSize', () => {
  const att = (len: number): ChatAttachment => ({ name: 'a.txt', kind: 'text', size: 1, media_type: 'text/plain', data: 'A'.repeat(len), thumbnail: null });
  it('passes a small message and refuses one near the WebSocket limit', () => {
    expect(checkMessageSize('hi', [att(10)])).toBeNull();
    expect(checkMessageSize('', [att(40 * 1024 * 1024)])).toBeNull();
    expect(checkMessageSize('x'.repeat(4 * 1024 * 1024), [att(40 * 1024 * 1024)])).toEqual({ code: 'message_size' });
  });
});

describe('checkSet and empty files', () => {
  it('judges a whole message by count and sum', () => {
    expect(checkSet(Array.from({ length: MAX_ATTACHMENTS }, () => ({ size: 1 })))).toBeNull();
    expect(checkSet(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ size: 1 })))).toEqual({ code: 'too_many' });
    expect(checkSet([{ size: MAX_TOTAL_BYTES }, { size: 1 }])).toEqual({ code: 'total' });
  });
  it('refuses an empty image or PDF but takes an empty text file', () => {
    expect(checkLimits({ name: 'a.png', kind: 'image', size: 0 }, { count: 0, bytes: 0 })).toEqual({ code: 'unsupported', name: 'a.png' });
    expect(checkLimits({ name: 'a.pdf', kind: 'pdf', size: 0 }, { count: 0, bytes: 0 })).toEqual({ code: 'unsupported', name: 'a.pdf' });
    expect(checkLimits({ name: 'a.txt', kind: 'text', size: 0 }, { count: 0, bytes: 0 })).toBeNull();
  });
  it('names a nameless file from its type', () => {
    expect(defaultName({ kind: 'image', mediaType: 'image/png' })).toBe('image.png');
    expect(defaultName({ kind: 'image', mediaType: 'image/jpeg' })).toBe('image.jpg');
    expect(defaultName({ kind: 'text', mediaType: 'text/plain' })).toBe('file.txt');
  });
});

describe('checkLimits', () => {
  const none = { count: 0, bytes: 0 };
  it('holds an image or PDF to 20 MiB and text to 512 KiB, edge included', () => {
    expect(checkLimits({ name: 'a', kind: 'image', size: MAX_IMAGE_PDF_BYTES }, none)).toBeNull();
    expect(checkLimits({ name: 'a', kind: 'pdf', size: MAX_IMAGE_PDF_BYTES + 1 }, none)).toEqual({ code: 'too_large', name: 'a', kind: 'pdf' });
    expect(checkLimits({ name: 'a', kind: 'text', size: MAX_TEXT_BYTES }, none)).toBeNull();
    expect(checkLimits({ name: 'a', kind: 'text', size: MAX_TEXT_BYTES + 1 }, none)).toEqual({ code: 'too_large', name: 'a', kind: 'text' });
  });
  it('allows 20 files and 30 MiB in all', () => {
    expect(checkLimits({ name: 'a', kind: 'text', size: 1 }, { count: MAX_ATTACHMENTS - 1, bytes: 0 })).toBeNull();
    expect(checkLimits({ name: 'a', kind: 'text', size: 1 }, { count: MAX_ATTACHMENTS, bytes: 0 })).toEqual({ code: 'too_many' });
    expect(checkLimits({ name: 'a', kind: 'image', size: 1 }, { count: 1, bytes: MAX_TOTAL_BYTES - 1 })).toBeNull();
    expect(checkLimits({ name: 'a', kind: 'image', size: 2 }, { count: 1, bytes: MAX_TOTAL_BYTES - 1 })).toEqual({ code: 'total' });
  });
});

describe('refusalMessage', () => {
  it('words each refusal with the limits of the dictionary', () => {
    const t = translator('ja');
    expect(refusalMessage({ code: 'too_large', name: 'a.png', kind: 'image' }, t)).toBe('a.pngは大きすぎます（上限20MB）');
    expect(refusalMessage({ code: 'too_large', name: 'a.txt', kind: 'text' }, t)).toBe('a.txtは大きすぎます（上限512KB）');
    expect(refusalMessage({ code: 'unsupported', name: 'a.zip' }, t)).toBe('a.zipは添付できない種類です（画像・PDF・テキストのみ）');
    expect(refusalMessage({ code: 'too_many' }, t)).toBe('一度に添付できるのは20個までです');
    expect(refusalMessage({ code: 'total' }, t)).toBe('添付は合わせて30MBまでです');
  });
});

describe('readAttachments', () => {
  const text = (name: string, body: string) => new File([body], name, { type: 'text/plain' });

  it('reads files in order to base64, with the kind and size', async () => {
    const r = await readAttachments([text('a.txt', 'hi'), new File([new Uint8Array([1, 2, 3])], 'p.pdf')], []);
    expect(r.refusal).toBeNull();
    expect(r.added).toMatchObject([
      { name: 'a.txt', kind: 'text', size: 2, media_type: 'text/plain', data: btoa('hi'), thumbnail: null },
      { name: 'p.pdf', kind: 'pdf', size: 3, media_type: 'application/pdf', data: btoa('\x01\x02\x03') },
    ]);
  });

  it('keeps the good ones and reports the first refusal', async () => {
    const r = await readAttachments([new File([new Uint8Array([0])], 'x.bin'), text('b.txt', 'b'), new File([new Uint8Array([0])], 'y.bin')], []);
    expect(r.added.map((a) => a.name)).toEqual(['b.txt']);
    expect(r.refusal).toEqual({ code: 'unsupported', name: 'x.bin' });
  });

  it('counts what is already attached against the count and the sum', async () => {
    const existing = Array.from({ length: MAX_ATTACHMENTS - 1 }, () => ({ size: 1 }) as ChatAttachment);
    const r = await readAttachments([text('a.txt', 'a'), text('b.txt', 'b')], existing);
    expect(r.added.map((a) => a.name)).toEqual(['a.txt']);
    expect(r.refusal).toEqual({ code: 'too_many' });
  });

  it('turns an image with no thumbnail (unreadable by the browser) into one without it', async () => {
    const r = await readAttachments([new File([new Uint8Array([1])], 'a.heic', { type: 'image/heic' })], []);
    expect(r.added[0]).toMatchObject({ kind: 'image', media_type: 'image/heic', thumbnail: null });
  });
});

describe('toWireAttachment', () => {
  it('sends only name, type, data and a thumbnail that exists', () => {
    const base = { name: 'a.png', kind: 'image', size: 3, media_type: 'image/png', data: 'AA' } as const;
    expect(toWireAttachment({ ...base, thumbnail: null })).toEqual({ name: 'a.png', media_type: 'image/png', data: 'AA' });
    expect(toWireAttachment({ ...base, thumbnail: 'data:image/jpeg;base64,x' })).toEqual({ name: 'a.png', media_type: 'image/png', data: 'AA', thumbnail: 'data:image/jpeg;base64,x' });
  });
});

describe('readAttachments: big text candidates', () => {
  const big = MAX_TEXT_BYTES + 1;
  it('says "too large" for big text and "not a kind" for a big binary (only its head is read)', async () => {
    const text = new File([new Uint8Array(big).fill(65)], 'big.txt');
    const bin = new File([new Uint8Array(big)], 'big.bin');
    expect((await readAttachments([text], [])).refusal).toEqual({ code: 'too_large', name: 'big.txt', kind: 'text' });
    expect((await readAttachments([bin], [])).refusal).toEqual({ code: 'unsupported', name: 'big.bin' });
  });
  it('names a pasted image with no name and refuses an empty one', async () => {
    const r = await readAttachments([new File([new Uint8Array([1])], '', { type: 'image/png' }), new File([], 'e.png', { type: 'image/png' }), new File([], 'e.txt')], []);
    expect(r.added.map((a) => a.name)).toEqual(['image.png', 'e.txt']);
    expect(r.refusal).toEqual({ code: 'unsupported', name: 'e.png' });
  });
});

describe('base64FromDataUrl and failures', () => {
  it('takes what follows the comma, and nothing from the comma-less URL of an empty Blob', () => {
    expect(base64FromDataUrl('data:text/plain;base64,aGk=')).toBe('aGk=');
    expect(base64FromDataUrl('data:')).toBe('');
    expect(base64FromDataUrl('')).toBe('');
  });
  it('attaches an empty text file with empty data', async () => {
    const r = await readAttachments([new File([], 'empty.txt')], []);
    expect(r.added).toMatchObject([{ name: 'empty.txt', size: 0, data: '' }]);
  });
  it('turns a file that cannot be read into a refusal and keeps the rest', async () => {
    const bad = new File(['x'], 'bad.txt');
    Object.defineProperty(bad, 'arrayBuffer', { value: () => Promise.reject(new Error('gone')) });
    const r = await readAttachments([bad, new File(['ok'], 'ok.txt')], []);
    expect(r.added.map((a) => a.name)).toEqual(['ok.txt']);
    expect(r.refusal).toEqual({ code: 'unsupported', name: 'bad.txt' });
  });
});
