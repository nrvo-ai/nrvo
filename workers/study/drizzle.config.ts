// Study's two migration sets on Workers, one per kind of Durable Object: `STUDY_DB=account` (the
// account object's Study tables, the host's identity tables and the kernel's change log) or
// `STUDY_DB=space` (a space object's tables, the change log and the host's outbox).
// `npm run db:generate` runs both.
import { defineConfig } from 'drizzle-kit';

const side = process.env.STUDY_DB ?? 'account';
if (side !== 'account' && side !== 'space')
  throw new Error(`STUDY_DB must be account or space (got ${side}).`);

export default defineConfig({
  dialect: 'sqlite',
  driver: 'durable-sqlite',
  schema:
    side === 'account'
      ? [
          './src/schema/account.ts',
          '../../packages/host/src/schema.ts',
          '../../packages/kernel/src/schema.ts',
        ]
      : [
          './src/schema/space.ts',
          '../../packages/documents/src/workers/schema.ts',
          '../../packages/kernel/src/schema.ts',
          '../../packages/host/src/outboxSchema.ts',
        ],
  out: `./drizzle/${side}`,
});
