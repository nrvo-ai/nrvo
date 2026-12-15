import * as documentsSchema from '@nrvo/documents/schema';
import { DOCUMENTS_SCHEMA } from '@nrvo/documents/schema';
import * as kernelSchema from '@nrvo/kernel-pg';
import * as knowledgeSchema from '@nrvo/knowledge/schema';
import { KNOWLEDGE_SCHEMA } from '@nrvo/knowledge/schema';
import * as mediaSchema from '@nrvo/media/schema';
import { MEDIA_SCHEMA } from '@nrvo/media/schema';
import * as transcriptsSchema from '@nrvo/transcripts/schema';
import { TRANSCRIPTS_SCHEMA } from '@nrvo/transcripts/schema';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from './env.ts';
import { setupKernel } from './kernel.ts';
import * as studySchema from './schema.ts';

export const sqlClient = postgres(env.databaseUrl, {
  max: 10,
  onnotice: () => {},
  // Kernel and module tables live in their own schemas; raw SQL names them unqualified.
  connection: {
    search_path: `${studySchema.STUDY_SCHEMA}, kernel, ${KNOWLEDGE_SCHEMA}, ${DOCUMENTS_SCHEMA}, ${MEDIA_SCHEMA}, ${TRANSCRIPTS_SCHEMA}, public`,
  },
});

export const schema = {
  users: kernelSchema.users,
  teams: kernelSchema.teams,
  teamMembers: kernelSchema.teamMembers,
  apiTokens: kernelSchema.apiTokens,
  changes: kernelSchema.changes,
  jobs: kernelSchema.jobs,
  ...knowledgeSchema,
  ...documentsSchema,
  ...mediaSchema,
  ...transcriptsSchema,
  ...studySchema,
};

export const db = drizzle(sqlClient, { schema, casing: 'snake_case' });

export type Db = typeof db;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

setupKernel(db, sqlClient);
