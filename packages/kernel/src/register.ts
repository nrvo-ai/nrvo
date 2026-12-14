// What a variant tells the kernel about itself, at the type level. A variant augments
// `Register` once (see a variant's kernel.ts):
//
//   declare module '@nrvo/kernel' {
//     interface Register {
//       inputs: typeof opInputs;          // op name → Zod input schema (composed from modules)
//       outputs: OpOutputs;               // op name → result
//       compactOutputs: CompactOpOutputs; // op name → result with `compact: true`
//       db: Db;                           // the variant's Drizzle database (all modules' tables)
//       busMessage: BusMessage;           // realtime messages its modules publish
//     }
//   }
//
// Without it (the kernel's own typecheck and tests) everything falls back to loose defaults.
//
// The runtime side holds definitions only, never data: at module load a variant calls
// `useOpInputs` (and `useInputAliases`), `defineOp` for each op and `registerScopeKind` for each
// scope kind. There is no kernel-wide database: each Durable Object creates its own `db` over its
// storage, runs KERNEL_CHANGES_DDL, and passes `{ db, storage, bus, queue, self, role }` to `executeOp`.

import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import type { z } from 'zod';

// biome-ignore lint/suspicious/noEmptyInterface: augmented by variants (declaration merging)
export interface Register {}

type Field<K extends string, D> = Register extends { [P in K]: infer T } ? T : D;

/** Op name → Zod input schema. */
export type OpInputs = Field<'inputs', Record<string, z.ZodType>>;
export type OpName = keyof OpInputs & string;
type InputSchema<N extends OpName> = OpInputs[N] extends z.ZodType ? OpInputs[N] : z.ZodType;
export type OpInput<N extends OpName> = z.input<InputSchema<N>>;
export type OpParsed<N extends OpName> = z.output<InputSchema<N>>;

type Outputs = Field<'outputs', Record<string, unknown>>;
type CompactOutputs = Field<'compactOutputs', Record<never, unknown>>;
type Out<N extends OpName> = N extends keyof Outputs ? Outputs[N] : unknown;

/**
 * What op N returns for input I: the compact shape when I has `compact: true`, the full one when
 * I has no `compact` or `compact: false`, and either when that is only known at run time.
 */
export type OpResult<N extends OpName, I = OpInput<N>> = N extends keyof CompactOutputs
  ? unknown extends I
    ? Out<N> | CompactOutputs[N]
    : I extends { compact?: infer C }
      ? [C] extends [false | undefined]
        ? Out<N>
        : [C] extends [true]
          ? CompactOutputs[N]
          : Out<N> | CompactOutputs[N]
      : Out<N>
  : Out<N>;

/** The variant's database (Drizzle over Durable Object SQLite, with every module's tables). */
export type Db = Field<'db', DrizzleSqliteDODatabase<Record<string, unknown>>>;
/** A transaction handle; ops always run inside one. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

/**
 * Names the variant's modules use in kernel tables, augmented separately from Register because
 * the tables' types depend on them (and Register's `db` depends on the tables):
 *
 *   declare module '@nrvo/kernel' {
 *     interface Names { changeEntity: ChangeEntity; jobKind: JobKind }
 *   }
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by variants (declaration merging)
export interface Names {}

/** Change-log entities (module-owned names, e.g. `wiki_page`). */
export type ChangeEntity = Names extends { changeEntity: infer E } ? E : string;
/** Job kinds the variant's modules handle. */
export type JobKind = Names extends { jobKind: infer K } ? K : string;

/** Realtime messages modules publish (the variant's wire format). */
export type BusMessage = Field<'busMessage', { type: string }>;
