// Signed requests between a Worker and its services (services/fetch, services/analysis): hex
// HMAC-SHA256 over the method, path, timestamp and the body's SHA-256, with a 5-minute window.
// WebCrypto, so it runs on Node and Workers alike.

export const SIGN_SKEW_MS = 300_000;
export const TS_HEADER = 'x-nrvo-ts';
export const SIG_HEADER = 'x-nrvo-sig';

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sigFor(secret: string, method: string, path: string, ts: string, body: Uint8Array) {
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', body as Uint8Array<ArrayBuffer>));
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(
    await crypto.subtle.sign('HMAC', key, enc.encode(`${method}\n${path}\n${ts}\n${bodyHash}`)),
  );
}

export async function signRequest(
  secret: string,
  method: string,
  path: string,
  body: Uint8Array,
  nowMs = Date.now(),
): Promise<{ 'x-nrvo-ts': string; 'x-nrvo-sig': string }> {
  const ts = String(nowMs);
  return { [TS_HEADER]: ts, [SIG_HEADER]: await sigFor(secret, method, path, ts, body) } as {
    'x-nrvo-ts': string;
    'x-nrvo-sig': string;
  };
}

/** Constant-time comparison of two hex strings of equal length. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyRequest(
  secret: string,
  method: string,
  path: string,
  body: Uint8Array,
  headers: Headers,
  nowMs = Date.now(),
): Promise<boolean> {
  const ts = headers.get(TS_HEADER);
  const sig = headers.get(SIG_HEADER);
  if (!ts || !sig || !/^\d{1,16}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Math.abs(nowMs - Number(ts)) > SIGN_SKEW_MS) return false;
  return sameHex(await sigFor(secret, method, path, ts, body), sig);
}
