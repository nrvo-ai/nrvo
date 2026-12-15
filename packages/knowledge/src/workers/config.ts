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

/** An op's description in the variant's words, else the module's. */
export function opDescription(name: string, moduleText: string): string {
  return current().config.descriptions?.[name] ?? moduleText;
}
