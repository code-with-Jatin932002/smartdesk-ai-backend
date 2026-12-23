import crypto from 'node:crypto';
import { extractText, getDocumentProxy } from 'unpdf';

/** Bump when cleaning/chunking changes, so unchanged documents are still re-indexed. */
export const CHUNKER_VERSION = 1;

/** A failure that retrying cannot fix (bad file, no text, too large ...). Message is safe to show to admins. */
export class PermanentIndexingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentIndexingError';
  }
}

export async function extractDocumentText(data: Buffer, mimeType: string): Promise<string> {
  if (mimeType === 'application/pdf') {
    try {
      // Bundled pdf.js 6.x never evaluates font code; text extraction only, no rendering.
      const pdf = await getDocumentProxy(new Uint8Array(data), { disableFontFace: true });
      const { text } = await extractText(pdf, { mergePages: false });
      return (Array.isArray(text) ? text : [text]).join('\n\n');
    } catch (err) {
      const name = (err as Error)?.name ?? '';
      if (name === 'PasswordException') throw new PermanentIndexingError('The PDF is password-protected');
      throw new PermanentIndexingError('The PDF could not be read (corrupt or unsupported)');
    }
  }
  if (mimeType.startsWith('text/')) return new TextDecoder('utf-8').decode(data);
  throw new PermanentIndexingError(`Unsupported document type ${mimeType}`);
}

/** Normalises extracted text: unicode, control chars, hyphenation, whitespace. */
export function cleanText(input: string): string {
  return (
    input
      .normalize('NFKC')
      .replace(/\r\n?/g, '\n')
      // control + zero-width characters (keep \n and \t)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u2060\uFEFF]/g, '')
      // words hyphenated across line breaks (PDF layout)
      .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
      .replace(/[ \t\u00A0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

function hardSplit(text: string, size: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Splits into pieces no longer than `max`: paragraphs, then sentences, then words. */
function units(text: string, max: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= max) {
      out.push(p);
      continue;
    }
    let buf = '';
    for (const sentence of p.split(/(?<=[.!?:;])\s+|\n/)) {
      const s = sentence.trim();
      if (!s) continue;
      if (s.length > max) {
        if (buf) out.push(buf);
        buf = '';
        out.push(...hardSplit(s, max));
      } else if (buf && buf.length + 1 + s.length > max) {
        out.push(buf);
        buf = s;
      } else {
        buf = buf ? `${buf} ${s}` : s;
      }
    }
    if (buf) out.push(buf);
  }
  return out;
}

function tail(text: string, n: number): string {
  if (n <= 0 || text.length <= n) return n <= 0 ? '' : text;
  const t = text.slice(-n);
  const space = t.indexOf(' ');
  return space >= 0 ? t.slice(space + 1) : t;
}

/**
 * Structure-aware chunking: packs paragraphs/sentences up to `size` characters, with
 * `overlap` characters carried over between consecutive chunks to preserve context.
 */
export function chunkText(text: string, size: number, overlap: number): string[] {
  const pieces = units(text, Math.max(50, size - overlap));
  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (!current) {
      current = piece;
    } else if (current.length + 2 + piece.length <= size) {
      current = `${current}\n\n${piece}`;
    } else {
      chunks.push(current);
      // overlap is capped so carry + separator + piece never exceeds the chunk size
      const room = size - 2 - piece.length;
      const carry = room > 0 ? tail(current, Math.min(overlap, room)) : '';
      current = carry ? `${carry}\n\n${piece}` : piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export const estimateTokenCount = (text: string) => Math.ceil(text.length / 4);

export function composeIndexText(title: string, summary: string | null, content: string): string {
  return [title, summary ?? '', content].filter(Boolean).join('\n\n');
}

export function contentHash(parts: (string | number)[]): string {
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex');
}
