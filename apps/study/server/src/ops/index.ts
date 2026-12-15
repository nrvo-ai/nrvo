// Importing a module registers its ops. Study configures the documents, knowledge, media and
// transcripts modules first (hosts.ts, recordings.ts), then its own ops, then the modules' ops;
// the order is the MCP tool order.
import '../db.ts'; // configures the kernel (op input schemas) before any op registers
import '../hosts.ts';
import './study.ts';
import './recordings.ts';
import { documentChangeEntities } from '@nrvo/documents';
import '@nrvo/documents/ops/documents';
import '@nrvo/knowledge/ops/wiki';
import '@nrvo/knowledge/ops/search';
import { type ChangeRow, type Ctx, registerChangeEntity } from '@nrvo/kernel-pg';
import { wikiPageChangeEntity } from '@nrvo/knowledge';
import { wikiApprovalChangeEntity, wikiGateResultChangeEntity } from '@nrvo/knowledge/ops/study';
import { resolveTranscript, transcriptChangeEntities, undoRunSwitch } from '@nrvo/transcripts';

for (const [name, def] of Object.entries(documentChangeEntities))
  registerChangeEntity(name as 'document' | 'document_triage' | 'doc_source', def as never);
registerChangeEntity('wiki_page', wikiPageChangeEntity as never);
registerChangeEntity('wiki_gate_result', wikiGateResultChangeEntity as never);
registerChangeEntity('wiki_approval', wikiApprovalChangeEntity as never);

// Transcript edits (recordings_editTranscript): undo removes or restores the edit, then the
// recording's transcript is rebuilt. Run switches undo by switching back.
for (const name of ['transcript_edit', 'session_speaker', 'transcript_segment'] as const) {
  const { rebuilds, ...def } = transcriptChangeEntities[name];
  registerChangeEntity(name, {
    ...def,
    ...(rebuilds
      ? {
          async afterRevert(ctx: Ctx, c: ChangeRow) {
            if (c.sessionId) await resolveTranscript(ctx.db, c.sessionId);
          },
        }
      : {}),
  } as never);
}
registerChangeEntity('speaker_voiceprint', transcriptChangeEntities.speaker_voiceprint as never);
registerChangeEntity('stt_run', {
  ...transcriptChangeEntities.stt_run,
  revert: (ctx: Ctx, c: ChangeRow) => undoRunSwitch(ctx, c),
} as never);
