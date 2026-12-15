// configureKnowledgeWorkers: the host and configuration the module's ops on Workers reach (set
// once at module load by the app). The configuration is the Postgres module's (KnowledgeConfig).

import type { KnowledgeConfig, KnowledgeExtensions } from '../hostTypes.ts';
import type { KnowledgeWorkerHost } from './host.ts';

let configured: { host: KnowledgeWorkerHost; config: KnowledgeConfig } | null = null;

export function configureKnowledgeWorkers(
  host: KnowledgeWorkerHost,
  config: KnowledgeConfig,
): void {
  configured = { host, config };
}

function current() {
  if (!configured) throw new Error('configureKnowledgeWorkers was not called.');
  return configured;
}

export const knowledgeWorkerHost = (): KnowledgeWorkerHost => current().host;
export const knowledgeWorkerConfig = (): KnowledgeConfig => current().config;

/** Study's extensions, or null when the variant leaves them off. */
export const knowledgeWorkerExtensions = (): KnowledgeExtensions | null =>
  current().config.extensions ?? null;

/**
 * An op's description, in the variant's words: on Workers every op takes its text from the
 * variant's `descriptions` (Study's knowledgeDescriptions.ts), so a missing one fails at start.
 */
export function opDescription(name: string): string {
  const text = current().config.descriptions?.[name];
  if (!text) throw new Error(`The knowledge configuration has no description for ${name}.`);
  return text;
}
