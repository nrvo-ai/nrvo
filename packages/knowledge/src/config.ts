// How a variant configures the knowledge module: its host (host.ts), the scope kinds its wikis
// and citations hang off, and the layout of each page kind. Call configureKnowledge once at
// startup, before any op runs.

import { WIKI_LAYOUT } from './contract/knowledge.ts';
import { WIKI_KINDS } from './contract/ops.ts';
import type { KnowledgeHost } from './host.ts';
import type { KnowledgeConfig, KnowledgeExtensions } from './hostTypes.ts';

export type { KnowledgeConfig, KnowledgeExtensions } from './hostTypes.ts';

export const DEFAULT_KNOWLEDGE_CONFIG: KnowledgeConfig = {
  scopes: { team: 'team', space: 'show', source: 'session' },
  layout: WIKI_LAYOUT,
  labels: { space: 'show', source: 'session' },
  kinds: WIKI_KINDS,
};

let current: { host: KnowledgeHost; config: KnowledgeConfig } | null = null;

/** Wire the knowledge module to a variant. */
export function configureKnowledge(
  host: KnowledgeHost,
  config: Partial<KnowledgeConfig> = {},
): void {
  current = { host, config: { ...DEFAULT_KNOWLEDGE_CONFIG, ...config } };
}

function configured() {
  if (!current) throw new Error('knowledge module used before configureKnowledge()');
  return current;
}

/** The variant's host (throws when the module was not configured). */
export const knowledgeHost = (): KnowledgeHost => configured().host;
export const knowledgeConfig = (): KnowledgeConfig => configured().config;

/** An op's description: the variant's override (config.descriptions), else the module's text. */
export function opDescription(name: string, moduleText: string): string {
  return current?.config.descriptions?.[name] ?? moduleText;
}

/**
 * Make a registered op's description go through opDescription when it is read (the MCP tool
 * list), not when the module is imported: the variant may configure after import. Takes the
 * definition defineOp returned (the registry's own object).
 */
export function variantDescribed(registered: object): void {
  const def = registered as { name: string; description: string };
  const own = Object.getOwnPropertyDescriptor(def, 'description');
  const moduleText = (): string => (own?.get ? own.get.call(def) : own?.value);
  Object.defineProperty(def, 'description', {
    get: () => opDescription(def.name, moduleText()),
    enumerable: true,
    configurable: true,
  });
}

/** The configured extensions, or null when none is on (AutoLogger) or nothing is configured yet. */
export function knowledgeExtensions(): KnowledgeExtensions | null {
  const ext = current?.config.extensions;
  if (!ext) return null;
  return ext.docCitations || ext.claimKinds?.length || ext.skillKinds ? ext : null;
}
