// Factory's server against real Postgres (its own migration set, never AutoLogger's database).

import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { db, sqlClient } from './db.ts';
import { resetDb } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await sqlClient.end();
});

describe('scaffold', () => {
  it('serves /healthz and applies its migrations', async () => {
    const res = await createApp().request('/healthz');
    expect(await res.json()).toEqual({ ok: true });
    const [row] = await db.execute(sql`select to_regnamespace('factory') is not null as ok`);
    expect(row).toMatchObject({ ok: true });
  });
});
