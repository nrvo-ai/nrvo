// With object storage the fixture also uploads one short silent WAV per session through the media
// ops (storage and the PUT are faked; nothing reaches S3).

import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.S3_BUCKET = 'test-bucket';
  process.env.S3_ACCESS_KEY_ID = 'test';
  process.env.S3_SECRET_ACCESS_KEY = 'test';
  process.env.S3_ENDPOINT = 'http://127.0.0.1:9';
});
const puts: number[] = [];
vi.mock('@nrvo/kernel-pg/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nrvo/kernel-pg/storage')>()),
  presignUploadTarget: async (_key: string, contentType: string) => ({
    uploadUrl: 'http://upload.invalid/put',
    headers: { 'Content-Type': contentType },
    expiresAt: new Date().toISOString(),
  }),
  finishUpload: async () => ({ size: 1234 }),
}));

const { SESSIONS, seedFixture } = await import('../../scripts/fixture.ts');
const { db, schema } = await import('../db/client.ts');
const { resetDb, setupDb } = await import('./harness.ts');

beforeAll(setupDb);

describe('fixture audio', () => {
  it('uploads one silent segment per session', async () => {
    vi.stubGlobal('fetch', async (_url: string, init: { body: Buffer }) => {
      puts.push(init.body.length);
      return new Response(null, { status: 200 });
    });
    await resetDb();
    await seedFixture();
    const rows = await db.select().from(schema.audioSegments);
    expect(rows).toHaveLength(SESSIONS.length);
    expect(rows.every((r) => r.status === 'ready')).toBe(true);
    expect(rows.map((r) => r.durationSec).sort()).toEqual(SESSIONS.map((s) => s.audioSec).sort());
    expect(puts.sort()).toEqual(SESSIONS.map((s) => 44 + s.audioSec * 8000).sort());
  });
});
