import '../helpers/setup-integration.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/prisma.js';
import { AiError } from '../../src/services/ai/types.js';
import { installMockAi, type MockEmbeddingProvider } from '../helpers/ai-mocks.js';
import { addMember, api, bearer, registerAccount, type TestAccount } from '../helpers/api.js';
import { KB, PRINTER_ARTICLE, VPN_ARTICLE, WIFI_ARTICLE, createArticle, indexingIdle, makePdf } from '../helpers/kb.js';

let embed: MockEmbeddingProvider;
beforeEach(() => {
  embed = installMockAi().embedding;
});

const as = (a: TestAccount) => bearer(a.accessToken);
const upload = (acc: TestAccount, buf: Buffer, name: string, fields: Record<string, string> = {}) => {
  let req = api().post(`${KB}/documents`).set(as(acc));
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach('file', buf, name);
};
const chunkCount = (articleId: string) => prisma.kbChunk.count({ where: { articleId } });
const embeddedChunks = async (articleId: string) =>
  Number((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${config.db.schema}"."kb_chunks" WHERE "articleId" = $1::uuid AND embedding IS NOT NULL`, articleId))[0]!.n);

async function org() {
  const admin = await registerAccount({ organizationName: 'Acme' });
  const [agent, employee] = await Promise.all([addMember(admin.organizationId, 'IT_SUPPORT_AGENT'), addMember(admin.organizationId, 'EMPLOYEE')]);
  return { admin, agent, employee };
}

describe('categories and articles', () => {
  it('admin authors, edits (with optimistic locking), publishes, archives and restores articles', async () => {
    const { admin, employee } = await org();
    const cat = await api().post(`${KB}/categories`).set(as(admin)).send({ name: 'Network' });
    expect(cat.status).toBe(201);

    const draft = await createArticle(admin, { ...WIFI_ARTICLE, categoryId: cat.body.data.id }, false);
    expect(draft).toMatchObject({ status: 'DRAFT', version: 1, category: { name: 'Network' }, sourceType: 'ARTICLE' });
    expect((await api().get(`${KB}/articles/${draft.id}`).set(as(employee))).status).toBe(404); // drafts are hidden

    const edited = await api().patch(`${KB}/articles/${draft.id}`).set(as(admin)).send({ version: 1, summary: 'Fix for no internet on WiFi' });
    expect(edited.body.data).toMatchObject({ version: 2, summary: 'Fix for no internet on WiFi' });
    const stale = await api().patch(`${KB}/articles/${draft.id}`).set(as(admin)).send({ version: 1, title: 'Overwrite' });
    expect(stale.status).toBe(409);

    const published = await api().post(`${KB}/articles/${draft.id}/publish`).set(as(admin));
    expect(published.body.data.status).toBe('PUBLISHED');
    const forEmployee = await api().get(`${KB}/articles/${draft.id}`).set(as(employee));
    expect(forEmployee.status).toBe(200);
    expect(forEmployee.body.data.index).toBeUndefined(); // processing internals are for managers
    expect(JSON.stringify(forEmployee.body.data.author)).not.toMatch(/@/); // no emails

    await indexingIdle();
    expect((await api().get(`${KB}/articles/${draft.id}`).set(as(admin))).body.data.index).toMatchObject({ status: 'INDEXED', chunkCount: 1, embeddingModel: 'mock-embedding-001' });

    const archived = await api().post(`${KB}/articles/${draft.id}/archive`).set(as(admin));
    expect(archived.body.data).toMatchObject({ status: 'ARCHIVED', index: { status: 'NOT_INDEXED', chunkCount: 0 } });
    expect(await chunkCount(draft.id)).toBe(0); // no longer retrievable
    expect((await api().get(`${KB}/articles/${draft.id}`).set(as(employee))).status).toBe(404);
    expect((await api().patch(`${KB}/articles/${draft.id}`).set(as(admin)).send({ version: 3, title: 'Nope nope' })).status).toBe(400);

    const restored = await api().post(`${KB}/articles/${draft.id}/restore`).set(as(admin));
    expect(restored.body.data.status).toBe('DRAFT');
    await indexingIdle();
    expect(await chunkCount(draft.id)).toBe(1);

    // deleting a category keeps its articles
    expect((await api().delete(`${KB}/categories/${cat.body.data.id}`).set(as(admin))).status).toBe(200);
    expect((await api().get(`${KB}/articles/${draft.id}`).set(as(admin))).body.data.category).toBeNull();

    const audit = await prisma.auditLog.findMany({ where: { organizationId: admin.organizationId, action: { startsWith: 'kb.' } }, select: { action: true } });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['kb.category_created', 'kb.article_created', 'kb.article_updated', 'kb.article_published', 'kb.article_archived', 'kb.article_restored', 'kb.category_deleted']),
    );
  });

  it('enforces permissions and audience', async () => {
    const { admin, agent, employee } = await org();
    expect((await api().post(`${KB}/articles`).set(as(employee)).send(WIFI_ARTICLE)).status).toBe(403);
    expect((await api().post(`${KB}/articles`).set(as(agent)).send(WIFI_ARTICLE)).status).toBe(403);
    expect((await api().post(`${KB}/categories`).set(as(employee)).send({ name: 'Hack' })).status).toBe(403);
    expect((await upload(employee, Buffer.from('hello world'), 'x.txt')).status).toBe(403);

    const everyone = await createArticle(admin, WIFI_ARTICLE);
    const staffOnly = await createArticle(admin, { ...VPN_ARTICLE, audience: 'STAFF' });
    await createArticle(admin, PRINTER_ARTICLE, false);

    const ids = async (acc: TestAccount) => (await api().get(`${KB}/articles`).set(as(acc))).body.data.map((a: { id: string }) => a.id).sort();
    expect(await ids(employee)).toEqual([everyone.id]);
    expect(await ids(agent)).toEqual([everyone.id, staffOnly.id].sort());
    expect((await ids(admin)).length).toBe(3);
    expect((await api().get(`${KB}/articles/${staffOnly.id}`).set(as(employee))).status).toBe(404);
    // filters cannot widen visibility
    expect((await api().get(`${KB}/articles?status=DRAFT`).set(as(employee))).body.data).toHaveLength(0);
    expect((await api().get(`${KB}/articles?search=globalconnect`).set(as(agent))).body.data.map((a: { id: string }) => a.id)).toEqual([staffOnly.id]);
  });
});

describe('document upload pipeline', () => {
  it('PDF: upload -> extract -> clean -> chunk -> embed -> pgvector', async () => {
    const { admin, employee } = await org();
    const pdf = makePdf(['Password reset guide', 'Go to the self-service portal and choose Forgot password.', 'You will receive a code by SMS.']);
    const res = await upload(admin, pdf, 'password-reset.pdf', { publish: 'true', audience: 'ALL' });
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ title: 'password-reset', sourceType: 'DOCUMENT', status: 'PUBLISHED', document: { fileName: 'password-reset.pdf', mimeType: 'application/pdf' } });
    expect(['PENDING', 'PROCESSING', 'INDEXED']).toContain(res.body.data.index.status);

    await indexingIdle();
    const article = await api().get(`${KB}/articles/${res.body.data.id}`).set(as(admin));
    expect(article.body.data.index).toMatchObject({ status: 'INDEXED', attempts: 1, error: null });
    expect(article.body.data.content).toContain('Forgot password');
    expect(await embeddedChunks(res.body.data.id)).toBe(article.body.data.index.chunkCount);
    expect(embed.calls.at(-1)!.task).toBe('RETRIEVAL_DOCUMENT');

    // original file is downloadable by readers, as an attachment
    const dl = await api().get(`${KB}/articles/${res.body.data.id}/document`).set(as(employee));
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename\*=UTF-8''password-reset\.pdf$/);
    expect(dl.headers['x-content-type-options']).toBe('nosniff');

    // usage was tracked against the organization
    const usage = await prisma.aiUsage.findMany({ where: { organizationId: admin.organizationId, operation: 'embed_document' } });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ success: true, provider: 'mock-embed' });
  });

  it('long text documents are split into overlapping chunks', async () => {
    const { admin } = await org();
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Section ${i + 1}. ${'Restart the docking station and check the network cable. '.repeat(6)}`);
    const res = await upload(admin, Buffer.from(paragraphs.join('\n\n')), 'docking.md');
    await indexingIdle();
    const n = await chunkCount(res.body.data.id);
    expect(n).toBeGreaterThan(3);
    const chunks = await prisma.kbChunk.findMany({ where: { articleId: res.body.data.id }, orderBy: { chunkIndex: 'asc' } });
    expect(chunks.every((c) => c.content.length <= config.kb.chunkSize)).toBe(true);
    expect(chunks.map((c) => c.chunkIndex)).toEqual([...Array(n).keys()]);
  });

  it('validates type, content and size', async () => {
    const { admin } = await org();
    expect((await upload(admin, Buffer.from('<script>alert(1)</script>'), 'page.html')).status).toBe(400);
    expect((await upload(admin, makePdf(['x']), 'notes.txt')).status).toBe(400); // pdf bytes as text
    expect((await upload(admin, Buffer.from('just text'), 'fake.pdf')).status).toBe(400); // text as pdf
    expect((await upload(admin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), 'img.png')).status).toBe(400);
    expect((await upload(admin, Buffer.alloc(0), 'empty.txt')).status).toBe(400);
    expect((await upload(admin, Buffer.alloc(config.kb.maxFileBytes + 1, 0x61), 'huge.txt')).status).toBe(413);
    expect((await api().post(`${KB}/documents`).set(as(admin)).field('title', 'No file')).status).toBe(400);
    expect(await prisma.kbArticle.count()).toBe(0);
  });

  it('rejects duplicate documents within an organization (but not across organizations)', async () => {
    const { admin } = await org();
    const other = await registerAccount({ organizationName: 'Globex' });
    const file = Buffer.from('VPN setup: install GlobalConnect and sign in with SSO.');
    const first = await upload(admin, file, 'vpn.txt');
    expect(first.status).toBe(202);
    const dup = await upload(admin, file, 'vpn-copy.txt');
    expect(dup.status).toBe(409);
    expect(dup.body.error.details[0].message).toBe(`duplicateOf:${first.body.data.id}`);
    expect((await upload(other, file, 'vpn.txt')).status).toBe(202);
  });

  it('a document without extractable text fails permanently with a clear reason', async () => {
    const { admin } = await org();
    const res = await upload(admin, makePdf([]), 'scanned.pdf');
    await indexingIdle();
    const a = await api().get(`${KB}/articles/${res.body.data.id}`).set(as(admin));
    expect(a.body.data.index).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(a.body.data.index.error).toMatch(/No extractable text/);
  });
});

describe('processing status, retries and re-indexing', () => {
  it('retries transient embedding failures automatically', async () => {
    const { admin } = await org();
    // fail the whole first attempt (initial call + in-call retries) -> the queue retries the job
    embed.failNext(config.ai.maxRetries + 1);
    const a = await createArticle(admin, WIFI_ARTICLE);
    await indexingIdle();
    const r = await api().get(`${KB}/articles/${a.id}`).set(as(admin));
    expect(r.body.data.index).toMatchObject({ status: 'INDEXED', attempts: 2, error: null });
    const failed = await prisma.aiUsage.count({ where: { organizationId: admin.organizationId, success: false } });
    expect(failed).toBeGreaterThan(0);
  });

  it('marks FAILED after max attempts, without leaking provider details, and can be retried', async () => {
    const { admin } = await org();
    // every attempt = 1 + AI_MAX_RETRIES provider calls
    embed.failNext(config.kb.indexMaxAttempts * (config.ai.maxRetries + 1), new AiError('AI_UNAVAILABLE', 'upstream 503 secret-ish details', true));
    const a = await createArticle(admin, WIFI_ARTICLE);
    await indexingIdle();
    const failed = await api().get(`${KB}/articles/${a.id}`).set(as(admin));
    expect(failed.body.data.index).toMatchObject({ status: 'FAILED', attempts: config.kb.indexMaxAttempts, error: 'The embedding service is temporarily unavailable' });
    expect((await api().get(`${KB}/articles?indexStatus=FAILED`).set(as(admin))).body.data).toHaveLength(1);

    const retry = await api().post(`${KB}/reindex`).set(as(admin)).send({ scope: 'failed' });
    expect(retry.status).toBe(202);
    expect(retry.body.data.queued).toBe(1);
    await indexingIdle();
    expect((await api().get(`${KB}/articles/${a.id}`).set(as(admin))).body.data.index.status).toBe('INDEXED');
    const stats = await api().get(`${KB}/index-status`).set(as(admin));
    expect(stats.body.data).toMatchObject({ byStatus: { INDEXED: 1 }, chunks: 1 });
  });

  it('skips unchanged content, re-embeds on edit or force, and re-indexes after a model change', async () => {
    const { admin } = await org();
    const a = await createArticle(admin, WIFI_ARTICLE);
    await indexingIdle();
    const callsAfterCreate = embed.calls.length;

    await api().post(`${KB}/articles/${a.id}/reindex`).set(as(admin)).send({ force: false });
    await indexingIdle();
    expect(embed.calls.length).toBe(callsAfterCreate); // content hash unchanged -> no paid call

    await api().post(`${KB}/articles/${a.id}/reindex`).set(as(admin)).send({});
    await indexingIdle();
    expect(embed.calls.length).toBe(callsAfterCreate + 1); // forced

    await api().patch(`${KB}/articles/${a.id}`).set(as(admin)).send({ version: 1, content: `${WIFI_ARTICLE.content}\n\nAlso check airplane mode.` });
    await indexingIdle();
    expect(embed.calls.length).toBe(callsAfterCreate + 2);

    // Embedding model upgraded: old vectors are excluded from search until re-indexed.
    embed.model = 'mock-embedding-002';
    const before = await api().get(`${KB}/search?q=wifi internet not working`).set(as(admin));
    expect(before.body.data).toHaveLength(0);
    const stale = await api().post(`${KB}/reindex`).set(as(admin)).send({ scope: 'stale' });
    expect(stale.body.data.queued).toBe(1);
    await indexingIdle();
    const after = await api().get(`${KB}/search?q=wifi internet not working`).set(as(admin));
    expect(after.body.data[0].articleId).toBe(a.id);
  });
});

describe('semantic search and tenant isolation', () => {
  it('returns the most relevant chunks with source references', async () => {
    const { admin, employee } = await org();
    const wifi = await createArticle(admin, WIFI_ARTICLE);
    await createArticle(admin, VPN_ARTICLE);
    await createArticle(admin, PRINTER_ARTICLE);
    await indexingIdle();

    const res = await api().get(`${KB}/search`).query({ q: 'laptop connected to wifi but internet not working' }).set(as(employee));
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ articleId: wifi.id, title: WIFI_ARTICLE.title, chunkIndex: 0 });
    expect(res.body.data[0].score).toBeGreaterThan(config.kb.minScore);
    expect(res.body.data[0].excerpt).toContain('Forget the Acme-Corp network');
    expect(embed.calls.at(-1)!.task).toBe('RETRIEVAL_QUERY');
    expect((await api().get(`${KB}/search?q=ab`).set(as(employee))).status).toBe(400);
  });

  it('never retrieves another organization’s documents, drafts or restricted audiences', async () => {
    const acme = await org();
    const globex = await org();
    // Globex has the PERFECT match; Acme has nothing about it.
    await createArticle(globex.admin, WIFI_ARTICLE);
    await createArticle(acme.admin, PRINTER_ARTICLE);
    await createArticle(acme.admin, { ...WIFI_ARTICLE, title: 'Draft wifi notes' }, false);
    await createArticle(acme.admin, { ...WIFI_ARTICLE, title: 'Staff-only wifi notes', audience: 'STAFF' });
    await indexingIdle();

    const q = { q: 'laptop connected to wifi but internet not working', limit: 10 };
    const employeeHits = await api().get(`${KB}/search`).query(q).set(as(acme.employee));
    expect(employeeHits.body.data.map((h: { title: string }) => h.title)).not.toEqual(expect.arrayContaining([WIFI_ARTICLE.title]));
    expect(employeeHits.body.data.every((h: { title: string }) => h.title === PRINTER_ARTICLE.title)).toBe(true);

    const agentHits = await api().get(`${KB}/search`).query(q).set(as(acme.agent));
    expect(agentHits.body.data[0].title).toBe('Staff-only wifi notes');

    // admins may preview drafts explicitly, still only within their organization
    const adminDrafts = await api().get(`${KB}/search`).query({ ...q, includeDrafts: 'true' }).set(as(acme.admin));
    const titles = adminDrafts.body.data.map((h: { title: string }) => h.title);
    expect(titles).toContain('Draft wifi notes');
    expect(titles).not.toContain(WIFI_ARTICLE.title);
    // the flag is ignored for non-managers
    const sneaky = await api().get(`${KB}/search`).query({ ...q, includeDrafts: 'true' }).set(as(acme.employee));
    expect(sneaky.body.data.map((h: { title: string }) => h.title)).not.toContain('Draft wifi notes');
  });

  it('cross-organization article ids return 404 on every endpoint', async () => {
    const acme = await org();
    const globex = await org();
    const a = await createArticle(globex.admin, WIFI_ARTICLE);
    const doc = await upload(globex.admin, Buffer.from('Globex internal VPN notes'), 'vpn.txt');
    const t = as(acme.admin);
    const responses = await Promise.all([
      api().get(`${KB}/articles/${a.id}`).set(t),
      api().patch(`${KB}/articles/${a.id}`).set(t).send({ version: 1, title: 'Hijacked title' }),
      api().post(`${KB}/articles/${a.id}/publish`).set(t),
      api().post(`${KB}/articles/${a.id}/archive`).set(t),
      api().post(`${KB}/articles/${a.id}/reindex`).set(t).send({}),
      api().delete(`${KB}/articles/${a.id}`).set(t),
      api().get(`${KB}/articles/${doc.body.data.id}/document`).set(t),
    ]);
    for (const r of responses) expect(r.status).toBe(404);
    expect(await prisma.kbArticle.count({ where: { organizationId: globex.admin.organizationId } })).toBe(2);
  });
});
