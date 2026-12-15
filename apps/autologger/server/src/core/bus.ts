// AutoLogger's realtime messages on top of the kernel bus. Its scopes are sessions and shows
// (topics `scope:session:<id>`, `scope:show:<id>`); the session and show sockets forward their
// topics' messages unchanged, so the wire format is these message types.

import type { CompilationStatus, LiveEntity, SessionServerMessage } from '@autologger/contract';
import { scopeTopic } from '@nrvo/kernel-pg';

export {
  listenForRemote,
  publish,
  subscribe,
  subscribeAll,
  type Topic,
} from '@nrvo/kernel-pg';

export type BusMessage =
  | SessionServerMessage
  | { type: 'access_changed'; userId: string }
  | { type: 'show_changed'; showId: string; entity: 'category' | 'show' | 'device' }
  /** On a show's topic: a compilation was created, progressed, finished or deleted. */
  | {
      type: 'compilation_changed';
      showId: string;
      id: string;
      status: CompilationStatus | 'deleted';
    };

export const sessionTopic = (id: string) => scopeTopic('session', id);
export const showTopic = (id: string) => scopeTopic('show', id);

/** Helper for the common "row changed in a session" message. */
export function changeMessage(
  entity: LiveEntity,
  op: 'upsert' | 'delete',
  id: string,
  data?: unknown,
): SessionServerMessage {
  return { type: 'change', entity, op, id, ...(data === undefined ? {} : { data }) };
}

/** A row change too big for NOTIFY becomes "refetch" (other processes' clients refetch). */
export function slimMessage(m: BusMessage): BusMessage | null {
  return m.type === 'change' ? { type: 'invalidate', entity: m.entity } : null;
}
