// The market Worker's two migration sets, one per kind of Durable Object: `MARKETS_DB=account`
// (the account object's tables, the host's identity tables and the kernel's change log) or
// `MARKETS_DB=desk` (a desk object's authored tables, the change log and the host's outbox).
// `npm run db:generate` runs both.
import { defineConfig } from 'drizzle-kit';

const side = process.env.MARKETS_DB ?? 'account';
if (side !== 'account' && side !== 'desk')
  throw new Error(`MARKETS_DB must be account or desk (got ${side}).`);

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
          './src/schema/desk.ts',
          '../../packages/kernel/src/schema.ts',
          '../../packages/host/src/outboxSchema.ts',
        ],
  out: `./drizzle/${side}`,
});
