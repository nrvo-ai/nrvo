// Realtime fan-out inside one Durable Object. Each object owns one Bus (in memory): ops publish to
// it after their transaction commits, and the object's sockets and long-polls subscribe to it.
// Nothing crosses objects or isolates here; a message for another object is an RPC to it.

import type { BusMessage } from './register.ts';

export type { BusMessage };

/**
 * Topics: `scope:<kind>:<id>` (everything published about one scope, e.g. `scope:card:<id>`)
 * and `user:<id>` (a user's access changed). Topics are internal: sockets subscribe to them and
 * forward the messages, so the wire format does not depend on them.
 */
export type Topic = `scope:${string}:${string}` | `user:${string}`;

/** The topic of scope `kind`/`id`. */
export const scopeTopic = <K extends string>(kind: K, id: string): `scope:${K}:${string}` =>
  `scope:${kind}:${id}`;

type Listener = (m: BusMessage) => void;
type AnyListener = (topic: Topic, m: BusMessage) => void;

export class Bus {
  readonly #topics = new Map<Topic, Set<Listener>>();
  readonly #all = new Set<AnyListener>();

  publish(topic: Topic, message: BusMessage): void {
    for (const fn of [...(this.#topics.get(topic) ?? [])]) deliver(() => fn(message));
    for (const fn of [...this.#all]) deliver(() => fn(topic, message));
  }

  subscribe(topic: Topic, fn: Listener): () => void {
    const set = this.#topics.get(topic) ?? new Set();
    this.#topics.set(topic, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.#topics.get(topic) === set) this.#topics.delete(topic);
    };
  }

  /** Every message on every topic. Used by long-poll ops to watch before they know which topics
   * matter, so nothing published meanwhile is missed. */
  subscribeAll(fn: AnyListener): () => void {
    this.#all.add(fn);
    return () => void this.#all.delete(fn);
  }

  /** Listeners subscribed now, on every topic and to all (a finished long-poll leaves none). */
  listenerCount(): number {
    let n = this.#all.size;
    for (const set of this.#topics.values()) n += set.size;
    return n;
  }
}

/** One subscriber's failure must not stop delivery to the others (or fail the publishing op). */
function deliver(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.error('bus subscriber failed', e);
  }
}
