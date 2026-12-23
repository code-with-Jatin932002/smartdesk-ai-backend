import crypto from 'node:crypto';
import path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import { AppError } from '../../utils/app-error.js';

/**
 * Allow-list of attachment types. The type is detected from the file CONTENT (magic bytes)
 * and must agree with the extension. SVG/HTML/scripts/executables are never accepted.
 */
const BINARY_TYPES: Record<string, readonly string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
  'application/zip': ['zip'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
};

/** Plain-text formats have no magic bytes; they must be valid UTF-8 without NUL bytes. */
const TEXT_TYPES: Record<string, string> = { txt: 'text/plain', log: 'text/plain', csv: 'text/csv' };

/** Which types an upload endpoint accepts. Binary types are verified by magic bytes, text types by UTF-8 decoding. */
export interface UploadPolicy {
  binary: Record<string, readonly string[]>;
  text: Record<string, string>;
}

export const ATTACHMENT_POLICY: UploadPolicy = { binary: BINARY_TYPES, text: TEXT_TYPES };

/** Knowledge-base source documents: only formats we can extract text from. */
export const KB_DOCUMENT_POLICY: UploadPolicy = {
  binary: { 'application/pdf': ['pdf'] },
  text: { txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown' },
};

const allowedExtensions = (p: UploadPolicy) => [...Object.values(p.binary).flat(), ...Object.keys(p.text)];
export const ALLOWED_EXTENSIONS = allowedExtensions(ATTACHMENT_POLICY);

export interface ValidatedFile {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export function sanitizeFileName(original: string): string {
  const base = path
    .basename(original.replace(/\\/g, '/'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"<>|:*?/\\]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base.slice(-200) || 'file';
}

function isUtf8Text(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export async function validateUpload(originalName: string, data: Buffer, policy: UploadPolicy = ATTACHMENT_POLICY): Promise<ValidatedFile> {
  const allowed = allowedExtensions(policy);
  const fileName = sanitizeFileName(originalName);
  if (data.length === 0) throw AppError.badRequest(`"${fileName}" is empty`);
  const ext = path.extname(fileName).slice(1).toLowerCase();
  if (!allowed.includes(ext)) {
    throw AppError.badRequest(`File type ".${ext || '?'}" is not allowed. Allowed: ${allowed.join(', ')}`);
  }

  const detected = await fileTypeFromBuffer(data);
  let mimeType: string;
  if (detected) {
    const exts = policy.binary[detected.mime];
    if (!exts || !exts.includes(ext)) throw AppError.badRequest(`"${fileName}" content does not match its extension`);
    mimeType = detected.mime;
  } else {
    const textMime = policy.text[ext];
    if (!textMime || !isUtf8Text(data)) throw AppError.badRequest(`"${fileName}" content does not match its extension`);
    mimeType = textMime;
  }

  return { fileName, mimeType, sizeBytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
}
