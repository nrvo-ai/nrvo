// Factory RPC client: POST <factoryUrl>/api/rpc/<op> with a bearer token.

export class FactoryError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'FactoryError';
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_TIMEOUT_MS = 70_000;

export async function rpc(creds, op, input = {}, opts = {}) {
  const { fetchImpl = fetch, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  let res;
  let text;
  try {
    res = await fetchImpl(`${creds.factoryUrl}/api/rpc/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
      body: JSON.stringify(input ?? {}),
      signal: AbortSignal.any(signals),
    });
    text = await res.text();
  } catch (e) {
    // Never echo the underlying message: it can carry request headers.
    const why =
      e?.name === 'TimeoutError' || e?.name === 'AbortError'
        ? 'request timed out or aborted'
        : 'network error';
    throw new FactoryError('unavailable', `Cannot reach Factory (${why})`, 0);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FactoryError(
      'unavailable',
      `Factory sent a non-JSON reply (HTTP ${res.status})`,
      res.status,
    );
  }
  if (body?.ok === true) return body.data;
  if (body?.ok === false && body.error) {
    throw new FactoryError(
      String(body.error.code ?? 'unavailable'),
      String(body.error.message ?? ''),
      res.status,
    );
  }
  throw new FactoryError(
    'unavailable',
    `Factory sent an unexpected reply (HTTP ${res.status})`,
    res.status,
  );
}
