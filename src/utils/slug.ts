import crypto from 'node:crypto';

export function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function uniqueSlug(input: string): string {
  const base = slugify(input) || 'org';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}
