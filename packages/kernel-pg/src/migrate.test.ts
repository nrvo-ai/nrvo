// The migration helpers without a database: the journal reader and the worker's wait loop. The
// locked runner and pendingMigrations run against real Postgres in each variant's tests.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readMigrationJournal, waitForMigrations } from './migrate.ts';

describe('readMigrationJournal', () => {
  it("reads a drizzle-kit folder's meta/_journal.json", () => {
    const folder = mkdtempSync(join(tmpdir(), 'kernel-migrate-'));
    mkdirSync(join(folder, 'meta'));
    const journal = { entries: [{ tag: '0000_init', when: 1 }] };
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    expect(readMigrationJournal(folder)).toEqual(journal);
  });
});

describe('waitForMigrations', () => {
  it('returns once nothing is pending, logging each new state once', async () => {
    const answers = [['0002_b', '0003_c'], ['0002_b', '0003_c'], ['0003_c'], []];
    const pending = vi.fn(async () => answers.shift()!);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await waitForMigrations(pending, 1);
      expect(pending).toHaveBeenCalledTimes(4);
      expect(log.mock.calls.map((c) => c[0])).toEqual([
        'waiting for migrations (the API applies them): 0003_c and 1 more',
        'waiting for migrations (the API applies them): 0003_c',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps waiting while the database is unreachable', async () => {
    let calls = 0;
    const pending = async () => {
      calls++;
      if (calls === 1) throw new Error('connection refused');
      return [];
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await waitForMigrations(pending, 1);
      expect(calls).toBe(2);
      expect(log.mock.calls[0]![0]).toContain('(database unreachable: connection refused)');
    } finally {
      log.mockRestore();
    }
  });
});
