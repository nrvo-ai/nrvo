import * as kernelSchema from '@nrvo/kernel-pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from './env.ts';
import { setupKernel } from './kernel.ts';
import * as factorySchema from './schema.ts';

export const sqlClient = postgres(env.databaseUrl, {
  max: 10,
  onnotice: () => {},
  // Kernel tables live in their own schema; raw SQL names them unqualified.
  connection: { search_path: `${factorySchema.FACTORY_SCHEMA}, kernel, public` },
});

export const schema = {
  users: kernelSchema.users,
  teams: kernelSchema.teams,
  teamMembers: kernelSchema.teamMembers,
  apiTokens: kernelSchema.apiTokens,
  changes: kernelSchema.changes,
  jobs: kernelSchema.jobs,
  ...factorySchema,
};

export const db = drizzle(sqlClient, { schema, casing: 'snake_case' });

export type Db = typeof db;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

setupKernel(db, sqlClient);
