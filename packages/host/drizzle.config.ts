// The host test Worker's two migration sets, one per kind of Durable Object: `HOST_DB=account`
// (host identity tables and the kernel's change log) or `HOST_DB=team` (the change log, the
// outbox and the test notes table). `npm run db:generate` runs both. Apps put src/schema.ts into their own
// account sets the same way.
import { defineConfig } from 'drizzle-kit';

const side = process.env.HOST_DB ?? 'account';
if (side !== 'account' && side !== 'team')
  throw new Error(`HOST_DB must be account or team (got ${side}).`);

export default defineConfig({
  dialect: 'sqlite',
  driver: 'durable-sqlite',
  schema:
    side === 'account'
      ? ['./src/schema.ts', '../kernel/src/schema.ts']
      : ['../kernel/src/schema.ts', './src/outboxSchema.ts', './test/notes.schema.ts'],
  out: `./test/drizzle/${side}`,
});
