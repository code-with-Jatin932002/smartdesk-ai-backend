import { kbIndexQueue } from '../../src/modules/kb/kb-indexing.js';
import { V1, api, bearer, type TestAccount } from './api.js';

export const KB = `${V1}/kb`;

/** Minimal valid single-page PDF with the given text lines (Helvetica). */
export function makePdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export const WIFI_ARTICLE = {
  title: 'WiFi connected but no internet',
  content:
    'If your laptop is connected to WiFi but the internet is not working:\n\n1. Turn WiFi off and on again.\n2. Forget the Acme-Corp network and re-join it with your SSO login.\n3. Run "ipconfig /renew" on Windows or renew the DHCP lease on macOS.\n\nIf the internet still does not work, contact the service desk.',
};
export const VPN_ARTICLE = {
  title: 'Connecting to the VPN',
  content: 'Install GlobalConnect from the self-service portal. Sign in with your SSO account. VPN is required for finance and HR systems when working remotely.',
};
export const PRINTER_ARTICLE = {
  title: 'Printer paper jam on floor 3',
  content: 'Open tray 2, remove the jammed paper carefully and close the tray. Toner cartridges are in the supply room.',
};

export async function createArticle(admin: TestAccount, body: Record<string, unknown>, publish = true) {
  const res = await api().post(`${KB}/articles`).set(bearer(admin.accessToken)).send({ ...body, publish });
  if (res.status !== 201) throw new Error(`create article failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; version: number; [k: string]: unknown };
}

export const indexingIdle = () => kbIndexQueue().onIdle();
