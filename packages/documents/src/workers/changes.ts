// The module's change-log entities (as ../changes.ts on Postgres), for the app to register:
// `for (const [name, def] of Object.entries(documentChangeEntities)) registerChangeEntity(name, def)`.
// Updates snapshot only the columns people decide; undo writes back just those.

import { type ChangeEntityDef, pickFields, snapshot } from '@nrvo/kernel';
import { docSources, documents } from './schema.ts';

/** What documents.approve / reject / withdraw change on a document. */
export const DOCUMENT_DECISION_FIELDS = ['status', 'note', 'decidedBy', 'decidedAt'];
/** What documents.note changes on a document (its own entity: undo never touches a decision). */
export const DOCUMENT_TRIAGE_FIELDS = [
  'triageNote',
  'triageTopic',
  'triageVerdict',
  'triagedBy',
  'triagedAt',
];
/** What sources.save changes on an allowlist entry. */
export const SOURCE_FIELDS = [
  'kind',
  'value',
  'trust',
  'label',
  'notes',
  'pollIntervalMin',
  'autoApprove',
];

/** An update's before/after snapshot of just `fields`. */
export const fieldsSnapshot = (row: object | undefined, fields: string[]) =>
  snapshot(pickFields(row as Record<string, unknown> | undefined, fields));

export const documentChangeEntities: Record<
  'document' | 'document_triage' | 'doc_source',
  ChangeEntityDef
> = {
  document: {
    table: documents,
    fields: DOCUMENT_DECISION_FIELDS,
    fieldsMovedMessage:
      'This document was decided again since; this change can no longer be undone.',
  },
  document_triage: {
    table: documents,
    fields: DOCUMENT_TRIAGE_FIELDS,
    fieldsMovedMessage:
      'This document was triaged again since; this change can no longer be undone.',
  },
  doc_source: {
    table: docSources,
    fields: SOURCE_FIELDS,
    fieldsMovedMessage:
      'This allowlist entry changed again since; this change can no longer be undone.',
  },
};
