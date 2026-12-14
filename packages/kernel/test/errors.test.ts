// toRpcError: what an unexpected error becomes on the wire.

import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { toRpcError } from '../src/errors.ts';
import { items } from './ops.ts';

describe('toRpcError', () => {
  it('maps a SQLite unique-constraint failure to conflict, also when it is the cause', () => {
    const direct = new Error('UNIQUE constraint failed: items.id: SQLITE_CONSTRAINT');
    const wrapped = new Error('Failed query: insert into items …', { cause: direct });
    for (const e of [direct, wrapped])
      expect(toRpcError(e)).toEqual({ code: 'conflict', message: 'That already exists.' });
  });

  it('maps a real duplicate insert through Drizzle to conflict', async () => {
    const stub = env.TEST.get(env.TEST.idFromName('errors-dup'));
    const err = await runInDurableObject(stub, async (obj) => {
      await obj.db.insert(items).values({ id: 'a', name: 'x' });
      try {
        await obj.db.insert(items).values({ id: 'a', name: 'y' });
      } catch (e) {
        return toRpcError(e);
      }
      return null;
    });
    expect(err).toEqual({ code: 'conflict', message: 'That already exists.' });
  });

  it('keeps other failures internal', () => {
    expect(toRpcError(new Error('CHECK constraint failed: x')).code).toBe('internal');
  });
});
