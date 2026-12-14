// Factory's two migration sets, one per kind of Durable Object: `FACTORY_DB=account` (the
// account object's Factory tables) or `FACTORY_DB=team` (a team object's). `npm run db:generate`
// runs both. Each set also creates the platform's tables its object holds: the host's identity
// tables and the kernel's change log (account), the change log (team).
import { defineConfig } from 'drizzle-kit';

const side = process.env.FACTORY_DB ?? 'account';
if (side !== 'account' && side !== 'team')
  throw new Error(`FACTORY_DB must be account or team (got ${side}).`);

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
      : ['./src/schema/team.ts', '../../packages/kernel/src/schema.ts'],
  out: `./drizzle/${side}`,
});
