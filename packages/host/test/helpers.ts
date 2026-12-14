import { env, SELF } from 'cloudflare:test';
import { ACCOUNT_NAME } from '../src/index.ts';

export const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

/** Sign in with the dev login; returns the `Cookie` header value for the session. */
export async function devLogin(email: string, name = ''): Promise<string> {
  const res = await SELF.fetch('http://localhost/auth/dev-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name }),
  });
  if (res.status !== 200) throw new Error(`dev login: ${res.status} ${await res.text()}`);
  await res.text();
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('tst_session='));
  if (!cookie) throw new Error('no session cookie');
  return cookie.split(';')[0]!;
}
