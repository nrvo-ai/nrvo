// Per-host request spacing inside this process: the arXiv API asks for at most one request every
// 3 s. The service is the only caller of the API, so one process-wide queue per host keeps it.

const next = new Map<string, number>();

/** Wait until `host` may be called again, and reserve that slot. */
export async function waitSlot(host: string, intervalMs: number): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, next.get(host) ?? 0);
  next.set(host, at + intervalMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
