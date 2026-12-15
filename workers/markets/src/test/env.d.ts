// The pool's `cloudflare:test` env is the Worker's env.

import type { Env } from '../env.ts';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {}
}
