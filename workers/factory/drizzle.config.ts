// Factory's two migration sets, one per kind of Durable Object: `FACTORY_DB=account` (the
// account object's Factory tables) or `FACTORY_DB=team` (a team object's). `npm run db:generate`
// runs both. The host creates its own tables and the kernel's change log.
import { defineConfig } from 'drizzle-kit';

const side = process.env.FACTORY_DB ?? 'account';
if (side !== 'account' && side !== 'team')
  throw new Error(`FACTORY_DB must be account or team (got ${side}).`);

export default defineConfig({
  dialect: 'sqlite',
  driver: 'durable-sqlite',
  schema: `./src/schema/${side}.ts`,
  out: `./drizzle/${side}`,
});
