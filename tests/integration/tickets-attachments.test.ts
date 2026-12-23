import '../helpers/setup-integration.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/prisma.js';
import { api } from '../helpers/api.js';
import { EXE, PDF, PNG, T, as, createTicket, setupDesk } from '../helpers/tickets.js';

const upload = (ticketId: string, token: ReturnType<typeof as>, files: [Buffer, string][], fields: Record<string, string> = {}) => {
  let req = api().post(`${T}/${ticketId}/attachments`).set(token);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  for (const [buf, name] of files) req = req.attach('files', buf, name);
  return req;
};

// supertest response parser that collects the raw bytes
const binaryParser = (res: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void): void => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe('ticket attachments', () => {
  it('uploads, lists and downloads files securely', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const res = await upload(t.id, as(d.employee), [[PNG, 'screenshot.png'], [PDF, 'error-report.pdf'], [Buffer.from('ERROR 42\n'), 'app.log']]);
    expect(res.status).toBe(201);
    expect(res.body.data.map((a: { mimeType: string }) => a.mimeType)).toEqual(['image/png', 'application/pdf', 'text/plain']);
    expect(JSON.stringify(res.body)).not.toMatch(/storageKey/);

    const list = await api().get(`${T}/${t.id}/attachments`).set(as(d.admin));
    expect(list.body.data).toHaveLength(3);

    const png = res.body.data[0];
    const dl = await api().get(`${T}/${t.id}/attachments/${png.id}/download`).set(as(d.employee)).buffer(true).parse(binaryParser as unknown as (str: string) => unknown);
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.body as Buffer, PNG)).toBe(0);
    expect(dl.headers['content-type']).toBe('image/png');
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename\*=UTF-8''screenshot\.png$/);
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(dl.headers['cache-control']).toBe('private, no-store');

    // stored under a random key inside the private storage root
    const row = await prisma.ticketAttachment.findUniqueOrThrow({ where: { id: png.id } });
    expect(row.storageKey).not.toMatch(/screenshot/);
    expect(row.storageKey.startsWith(d.admin.organizationId)).toBe(true);
    await expect(fs.stat(path.join(config.storage.root, row.storageKey))).resolves.toBeTruthy();

    const history = await api().get(`${T}/${t.id}/activities`).set(as(d.employee));
    expect(history.body.data.filter((a: { type: string }) => a.type === 'ATTACHMENT_ADDED')).toHaveLength(3);
  });

  it('rejects dangerous, disguised, empty, oversized and excessive uploads', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const tok = as(d.employee);
    expect((await upload(t.id, tok, [[EXE, 'invoice.png']])).body.error.message).toMatch(/does not match/);
    expect((await upload(t.id, tok, [[EXE, 'setup.exe']])).status).toBe(400);
    expect((await upload(t.id, tok, [[Buffer.from('<svg onload="alert(1)"/>'), 'logo.svg']])).status).toBe(400);
    expect((await upload(t.id, tok, [[PNG, 'notes.txt']])).status).toBe(400); // binary content as text
    expect((await upload(t.id, tok, [[Buffer.alloc(0), 'empty.txt']])).status).toBe(400);
    expect((await upload(t.id, tok, [])).status).toBe(400);

    const tooBig = await upload(t.id, tok, [[Buffer.alloc(config.storage.maxFileBytes + 1, 0x61), 'huge.txt']]);
    expect(tooBig.status).toBe(413);
    const tooMany = await upload(t.id, tok, Array.from({ length: config.storage.maxFiles + 1 }, (_, i) => [PNG, `p${i}.png`] as [Buffer, string]));
    expect(tooMany.status).toBe(400);

    // nothing was persisted by the failed uploads
    expect(await prisma.ticketAttachment.count()).toBe(0);
  });

  it('sanitises file names (no path traversal)', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const res = await upload(t.id, as(d.employee), [[Buffer.from('hello'), '../../../etc/passwd.txt']]);
    expect(res.status).toBe(201);
    expect(res.body.data[0].fileName).toBe('passwd.txt');
  });

  it('internal attachments are hidden from the requester', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/accept`).set(as(d.agentB));
    const internal = await upload(t.id, as(d.agentB), [[Buffer.from('internal diagnostics'), 'diag.txt']], { isInternal: 'true' });
    expect(internal.status).toBe(201);
    const id = internal.body.data[0].id;

    expect((await api().get(`${T}/${t.id}/attachments`).set(as(d.employee))).body.data).toHaveLength(0);
    expect((await api().get(`${T}/${t.id}/attachments/${id}/download`).set(as(d.employee))).status).toBe(404);
    expect((await upload(t.id, as(d.employee), [[PNG, 'x.png']], { isInternal: 'true' })).status).toBe(403);

    // attachments on an internal note inherit its visibility
    const note = await api().post(`${T}/${t.id}/comments`).set(as(d.agentB)).send({ body: 'see logs', isInternal: true });
    const onNote = await upload(t.id, as(d.agentB), [[Buffer.from('log'), 'note.log']], { commentId: note.body.data.id, isInternal: 'false' });
    expect(onNote.body.data[0].isInternal).toBe(true);
    const history = await api().get(`${T}/${t.id}/activities`).set(as(d.employee));
    expect(history.body.data.some((a: { type: string }) => a.type === 'ATTACHMENT_ADDED')).toBe(false);
  });

  it('other users and other tenants cannot read attachments', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const res = await upload(t.id, as(d.employee), [[PNG, 'private.png']]);
    const id = res.body.data[0].id;
    expect((await api().get(`${T}/${t.id}/attachments/${id}/download`).set(as(d.employee2))).status).toBe(404);
    expect((await api().get(`${T}/${t.id}/attachments/${id}/download`).set(as(d.otherOrgAdmin))).status).toBe(404);
    expect((await upload(t.id, as(d.otherOrgAdmin), [[PNG, 'x.png']])).status).toBe(404);
    // attachment id paired with a different (visible) ticket
    const other = await createTicket(d.employee.accessToken);
    expect((await api().get(`${T}/${other.id}/attachments/${id}/download`).set(as(d.employee))).status).toBe(404);
  });

  it('only the uploader or an admin can delete; the file is removed from storage', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/accept`).set(as(d.agentB));
    const res = await upload(t.id, as(d.employee), [[PNG, 'a.png'], [PNG, 'b.png']]);
    const [a, b] = res.body.data as { id: string }[];

    expect((await api().delete(`${T}/${t.id}/attachments/${a!.id}`).set(as(d.agentB))).status).toBe(403);
    expect((await api().delete(`${T}/${t.id}/attachments/${a!.id}`).set(as(d.employee))).status).toBe(200);
    expect((await api().delete(`${T}/${t.id}/attachments/${b!.id}`).set(as(d.admin))).status).toBe(200);

    const row = await prisma.ticketAttachment.findUniqueOrThrow({ where: { id: a!.id } });
    expect(row.deletedAt).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    await expect(fs.stat(path.join(config.storage.root, row.storageKey))).rejects.toThrow();
    expect((await api().get(`${T}/${t.id}/attachments/${a!.id}/download`).set(as(d.employee))).status).toBe(404);

    const auditRows = await prisma.auditLog.count({ where: { action: 'ticket.attachment_deleted' } });
    expect(auditRows).toBe(2);
  });
});
