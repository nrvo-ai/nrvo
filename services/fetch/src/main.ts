// Starts services/fetch: FETCH_SECRET (required, shared with Study's Worker) and PORT (8790).

import { createFetchServer } from './server.ts';

const secret = process.env.FETCH_SECRET;
if (!secret) {
  console.error('FETCH_SECRET is required.');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8790);
const server = createFetchServer({ secret });
server.listen(port, process.env.HOST ?? '0.0.0.0', () => console.log(`fetch service on :${port}`));
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => server.close(() => process.exit(0)));
