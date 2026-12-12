// Importing a module registers its ops; the order is the MCP tool order.
import '../db.ts'; // configures the kernel (op input schemas) before any op registers
import './account.ts';
import './orchestrators.ts';
import './cards.ts';
import './inbox.ts';
import './installations.ts';
import './leads.ts';
import { conflict, registerChangeEntity } from '@nrvo/kernel';
import { cards, installations, leads, messages } from '../schema.ts';

// Cards and messages are plain table restores: undo puts the row's snapshot back.
registerChangeEntity('card', { table: cards } as never);
registerChangeEntity('message', { table: messages } as never);
// A lead's row holds its key and its card points at it: removing or reviving it from a snapshot
// would leave a dangling card or bring a dead key back. People retire leads from the board instead.
registerChangeEntity('lead', {
  table: leads,
  revert: async () => {
    throw conflict('A lead change cannot be undone; retire the lead from its card instead.');
  },
} as never);
// Removing an installation would cascade to its repos, cards and messages, and unclaiming it is a
// GitHub-side act: never undone here.
registerChangeEntity('installation', {
  table: installations,
  revert: async () => {
    throw conflict('An installation change cannot be undone; manage the App on GitHub.');
  },
} as never);
