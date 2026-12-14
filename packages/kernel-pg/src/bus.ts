// Realtime fan-out. Publishes in-process and through Postgres NOTIFY so that writes made by the
// worker (or another app instance) reach this process's WebSocket clients.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { sqlClient } from './db.ts';
import type { BusMessage } from './register.ts';

export type { BusMessage };

/**
 * Topics: `scope:<kind>:<id>` (everything published about one scope, e.g. `scope:session:<id>`)
 * and `user:<id>` (a user's access changed). Topics are internal: sockets subscribe to them and
 * forward the messages, so the wire format does not depend on them.
 */
export type Topic = `scope:${string}:${string}` | `user:${string}`;

/** The topic of scope `kind`/`id`. */
export const scopeTopic = <K extends string>(kind: K, id: string): `scope:${K}:${string}` =>
  `scope:${kind}:${id}`;

const CHANNEL = 'autologger';
const ORIGIN = randomUUID();
const MAX_NOTIFY = 7000;
const ANY = Symbol('any topic');

const emitter = new EventEmitter();
emitter.setMaxListeners(0);
let listening = false;

export function subscribe(topic: Topic, fn: (m: BusMessage) => void): () => void {
  emitter.on(topic, fn);
  return () => emitter.off(topic, fn);
}

/** Every message on every topic (local and remote). Used by long-poll ops to watch before they
 * know which topics matter, so nothing published meanwhile is missed. */
export function subscribeAll(fn: (topic: Topic, m: BusMessage) => void): () => void {
  emitter.on(ANY, fn);
  return () => emitter.off(ANY, fn);
}

function emit(topic: Topic, message: BusMessage): void {
  emitter.emit(topic, message);
  emitter.emit(ANY, topic, message);
}

export function publish(topic: Topic, message: BusMessage): void {
  emit(topic, message);
  let payload = JSON.stringify({ o: ORIGIN, t: topic, m: message });
  if (payload.length > MAX_NOTIFY) {
    const slim = slimmer?.(message);
    if (slim) payload = JSON.stringify({ o: ORIGIN, t: topic, m: slim });
  }
  if (payload.length > MAX_NOTIFY) return;
  sqlClient.notify(CHANNEL, payload).catch((e) => console.error('notify failed', e));
}

/**
 * A smaller stand-in for a message too big for NOTIFY (e.g. a row change → "refetch"), set by the
 * variant; without one, an oversized message reaches only this process's subscribers.
 */
let slimmer: ((m: BusMessage) => BusMessage | null) | null = null;

export function useBusSlimmer(fn: (m: BusMessage) => BusMessage | null): void {
  slimmer = fn;
}

/** Start receiving NOTIFYs from other processes. Call once at boot. */
export async function listenForRemote(): Promise<void> {
  if (listening) return;
  listening = true;
  await sqlClient.listen(CHANNEL, (raw) => {
    try {
      const { o, t, m } = JSON.parse(raw) as { o: string; t: Topic; m: BusMessage };
      if (o !== ORIGIN) emit(t, m);
    } catch {
      /* ignore malformed */
    }
  });
}
