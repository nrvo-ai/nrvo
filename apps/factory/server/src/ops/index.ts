// Importing a module registers its ops; the order is the MCP tool order.
import '../db.ts'; // configures the kernel (op input schemas) before any op registers
import './account.ts';
import './orchestrators.ts';
import './cards.ts';
import './inbox.ts';
import './installations.ts';
import './leads.ts';
import { registerChangeEntity } from '@nrvo/kernel';
import { cards, installations, leads, messages } from '../schema.ts';

// Agent writes are plain table restores: undo puts the row's snapshot back.
registerChangeEntity('card', { table: cards } as never);
registerChangeEntity('lead', { table: leads } as never);
registerChangeEntity('message', { table: messages } as never);
registerChangeEntity('installation', { table: installations } as never);
