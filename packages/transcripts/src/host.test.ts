// The transcripts module against a fake host: no database, no AutoLogger. A "lecture" variant
// (sources are lectures of courses) proves the module asks its host for everything outside its
// own tables.

import type { Ctx } from '@nrvo/kernel-pg';
import { describe, expect, it } from 'vitest';
import { deleteRecordingTranscripts, deleteSourceTranscripts } from './cleanup.ts';
import { configureTranscripts, transcriptsHost } from './config.ts';
import { labelled } from './find.ts';
import type { TranscriptsHost } from './host.ts';

const lectures: Record<string, { title: string; course: string }> = {
  l1: { title: 'Cells', course: 'Biology' },
  l2: { title: 'Atoms', course: 'Chemistry' },
  l3: { title: 'Bonds', course: 'Chemistry' },
};
const calls: string[] = [];
const unused = () => {
  throw new Error('not used by these tests');
};
const host: TranscriptsHost = {
  requireSource: unused,
  requireSpace: unused,
  requireTeamMember: unused,
  sourcesIn: unused,
  async sourceLabels(_db, ids) {
    calls.push(`sourceLabels ${ids.join(',')}`);
    return new Map(
      ids.flatMap((id) => {
        const l = lectures[id];
        return l ? [[id, { title: l.title, show: l.course }] as const] : [];
      }),
    );
  },
  source: unused,
  recordingStarts: unused,
  sourceStatus: unused,
  publishTranscript: unused,
  transcriptionSettings: unused,
  setTranscriptionSettings: unused,
  prepareImport: unused,
  importDone: unused,
  embeddingTranscriptAt: unused,
  setEmbeddingTranscriptAt: unused,
};
const ctx = { db: {} } as unknown as Ctx;

describe('transcripts module with a fake host', () => {
  it('refuses to run before the variant configures it', () => {
    expect(() => transcriptsHost()).toThrow(/configureTranscripts/);
  });

  it("labels find groups with the host's titles: most matches first, then title; unknown sources left out", async () => {
    configureTranscripts(host);
    const groups = await labelled(ctx, [
      { sessionId: 'l2', total: 3, counts: [3] },
      { sessionId: 'gone', total: 9, counts: [9] },
      { sessionId: 'l3', total: 5, counts: [5] },
      { sessionId: 'l1', total: 3, counts: [3] },
    ]);
    expect(calls).toEqual(['sourceLabels l2,gone,l3,l1']);
    expect(groups).toEqual([
      { sessionId: 'l3', title: 'Bonds', show: 'Chemistry', total: 5, counts: [5] },
      { sessionId: 'l2', title: 'Atoms', show: 'Chemistry', total: 3, counts: [3] },
      { sessionId: 'l1', title: 'Cells', show: 'Biology', total: 3, counts: [3] },
    ]);
    // Keys in the order the query used to return them (agents see this JSON).
    expect(Object.keys(groups[0]!)).toEqual(['sessionId', 'title', 'show', 'total', 'counts']);
  });

  it('cleanup with no ids touches no table', async () => {
    const db = new Proxy({}, { get: () => unused }) as never;
    await deleteSourceTranscripts(db, []);
    await deleteRecordingTranscripts(db, []);
  });
});
