// Study's three migration sets on Workers, one per kind of Durable Object: `STUDY_DB=account` (the
// account object's Study tables, the host's identity tables and the kernel's change log),
// `STUDY_DB=space` (a space object's tables, the documents and knowledge modules', the change log
// and the host's outbox) or `STUDY_DB=team` (a team object's: the knowledge module's tables, the
// change log and the outbox). `npm run db:generate` runs all three.
import { defineConfig } from 'drizzle-kit';

const side = process.env.STUDY_DB ?? 'account';
if (side !== 'account' && side !== 'space' && side !== 'team')
  throw new Error(`STUDY_DB must be account, space or team (got ${side}).`);

const knowledge = '../../packages/knowledge/src/workers/schema.ts';
const shared = ['../../packages/kernel/src/schema.ts', '../../packages/host/src/outboxSchema.ts'];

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
      : side === 'space'
        ? [
            './src/schema/space.ts',
            '../../packages/documents/src/workers/schema.ts',
            knowledge,
            ...shared,
          ]
        : [knowledge, ...shared],
  out: `./drizzle/${side}`,
});
