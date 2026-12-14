// Long wiki bodies by upload (wiki.createUpload → PUT /api/wiki-uploads/<id> → bodyUploadId /
// appendUploadId, #425) and wiki.patch `all: true` (#379). Storage is an in-memory map.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => {
  process.env.S3_BUCKET = 'test-bucket';
  process.env.S3_ACCESS_KEY_ID = 'test';
  process.env.S3_SECRET_ACCESS_KEY = 'test';
  process.env.S3_ENDPOINT = 'http://127.0.0.1:9';
  return new Map<string, Uint8Array>();
});
vi.mock('@nrvo/kernel-pg/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nrvo/kernel-pg/storage')>()),
  putObjectBody: async (key: string, body: Uint8Array | string) =>
    void stored.set(key, typeof body === 'string' ? new TextEncoder().encode(body) : body),
  headObject: async (key: string) => {
    const b = stored.get(key);
    return b ? { size: b.length, contentType: 'text/markdown' } : null;
  },
  getObjectBytes: async (key: string) => stored.get(key) ?? null,
  deleteObject: async (key: string) => void stored.delete(key),
}));

const { asAgent, call, failsWith, makeUser, resetDb, setupDb, studio } = await import(
  './harness.ts'
);
const { createApp } = await import('../http/app.ts');
const { db, schema } = await import('../db/client.ts');
const { eq } = await import('drizzle-orm');
const app = createApp();

beforeAll(setupDb);
beforeEach(() => {
  stored.clear();
  return resetDb();
});

/** A client's `curl -T` of the file to uploadUrl (the short route, no sign-in). */
async function put(uploadUrl: string, text: string) {
  const res = await app.request(new URL(uploadUrl).pathname, { method: 'PUT', body: text });
  return { status: res.status, body: (await res.json()) as { ok: boolean } };
}

describe('wiki body uploads', () => {
  it('saves an uploaded body or appended section once, then the upload is gone', async () => {
    const { owner, show } = await studio();
    const agent = asAgent(owner);
    const up = await call(agent, 'wiki.createUpload', { showId: show.id });
    expect(up.uploadUrl).toMatch(/\/api\/wiki-uploads\/wup_[0-9a-z]{26}$/);
    expect(up.curl).toBe(`curl -sfT FILE ${up.uploadUrl}`);
    // Agents draft many pages before uploading: the URL lasts 2 hours.
    expect(Date.parse(up.expiresAt) - Date.now()).toBeGreaterThan(119 * 60_000);

    // Not PUT yet: conflict, nothing saved.
    const save = { showId: show.id, kind: 'person' as const, title: 'Dana' };
    await failsWith(call(agent, 'wiki.upsert', { ...save, bodyUploadId: up.uploadId }), 'conflict');
    await put(up.uploadUrl, 'first try'); // a PUT may be repeated; the last one counts
    await put(up.uploadUrl, `${String.fromCharCode(0xfeff)}Host of [[Cold open]].\n`); // a BOM is dropped
    const page = await call(agent, 'wiki.upsert', { ...save, bodyUploadId: up.uploadId });
    expect(page).toMatchObject({ unresolvedLinks: ['Cold open'] });
    expect((await call(owner, 'wiki.get', { pageId: page.id })).bodyMd).toBe(
      'Host of [[Cold open]].\n',
    );
    expect(stored.size).toBe(0);
    await failsWith(call(agent, 'wiki.upsert', { ...save, bodyUploadId: up.uploadId }), 'conflict');
    // A used upload no longer takes a PUT; neither does an unknown id or an oversized file.
    expect((await put(up.uploadUrl, 'again')).status).toBe(404);
    expect((await put(up.uploadUrl.replace(/wup_\w+$/, 'wup_nope'), 'x')).status).toBe(404);
    const big = await call(agent, 'wiki.createUpload', { showId: show.id });
    expect((await put(big.uploadUrl, 'x'.repeat(400_001))).status).toBe(413);
    // An expired slot takes no PUT.
    await db
      .update(schema.wikiUploads)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.wikiUploads.id, big.uploadId));
    expect((await put(big.uploadUrl, 'late')).status).toBe(404);
    expect(stored.size).toBe(0);
    // Exactly one of bodyMd / bodyUploadId.
    await failsWith(
      call(agent, 'wiki.upsert', { ...save, bodyMd: 'x', bodyUploadId: up.uploadId }),
      'bad_request',
    );
    await failsWith(call(agent, 'wiki.upsert', save as never), 'bad_request');

    const more = await call(agent, 'wiki.createUpload', { showId: show.id });
    await put(more.uploadUrl, '## Bits\nThe cold open.');
    await call(agent, 'wiki.patch', { pageId: page.id, appendUploadId: more.uploadId });
    expect((await call(owner, 'wiki.get', { pageId: page.id })).bodyMd).toBe(
      'Host of [[Cold open]].\n## Bits\nThe cold open.',
    );

    // An upload is only usable in its own show; strangers cannot create one.
    const other = await studio();
    const theirs = await call(asAgent(other.owner), 'wiki.createUpload', { showId: other.show.id });
    await put(theirs.uploadUrl, 'Not yours.');
    await failsWith(
      call(agent, 'wiki.patch', { pageId: page.id, appendUploadId: theirs.uploadId }),
      'conflict',
    );
    await failsWith(
      call(asAgent(await makeUser('stranger@example.com')), 'wiki.createUpload', {
        showId: show.id,
      }),
      'not_found',
    );
  });

  it('creates several uploads in one call with count', async () => {
    const { owner, show } = await studio();
    const agent = asAgent(owner);
    const batch = await call(agent, 'wiki.createUpload', { showId: show.id, count: 3 });
    const uploads = batch.uploads ?? [];
    expect(uploads).toHaveLength(3);
    expect(new Set(uploads.map((u) => u.uploadId)).size).toBe(3);
    expect(uploads[0]).toEqual({ uploadId: batch.uploadId, uploadUrl: batch.uploadUrl });
    for (const [i, u] of uploads.entries()) {
      expect((await put(u.uploadUrl, `Page ${i}.`)).body).toMatchObject({ ok: true });
      await call(agent, 'wiki.upsert', {
        showId: show.id,
        kind: 'topic',
        title: `Topic ${i}`,
        bodyUploadId: u.uploadId,
      });
    }
    expect(stored.size).toBe(0);
    await failsWith(
      call(agent, 'wiki.createUpload', { showId: show.id, count: 51 }),
      'bad_request',
    );
  });

  it('wiki.patch all: true replaces every occurrence, and needs at least one', async () => {
    const { owner, show } = await studio();
    const page = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Cold open',
      bodyMd: 'Dana opens. Tom laughs. Dana again.',
    });
    await failsWith(
      call(owner, 'wiki.patch', {
        pageId: page.id,
        edits: [{ find: 'Dana', replace: '[[Dana]]' }],
      }),
      'bad_request',
    );
    await call(owner, 'wiki.patch', {
      pageId: page.id,
      edits: [
        { find: 'Dana', replace: '[[Dana]]', all: true },
        { find: 'Tom', replace: '[[Tom]]' },
      ],
    });
    expect((await call(owner, 'wiki.get', { pageId: page.id })).bodyMd).toBe(
      '[[Dana]] opens. [[Tom]] laughs. [[Dana]] again.',
    );
    await failsWith(
      call(owner, 'wiki.patch', {
        pageId: page.id,
        edits: [{ find: 'Sam', replace: '[[Sam]]', all: true }],
      }),
      'bad_request',
    );
  });
});
