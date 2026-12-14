// What a variant tells the MCP endpoint: its name, instructions, prompts and schema details.

import type { z } from 'zod';

export interface PromptDef {
  name: string;
  title: string;
  description: string;
  arguments: { name: string; description: string; required: boolean }[];
  render(args: Record<string, string>): string;
}

export interface McpConfig {
  /** serverInfo.name, e.g. "autologger". */
  name: string;
  /** serverInfo.title and how the instructions name the server, e.g. "AutoLogger". */
  title: string;
  /** App version; the tool-list hash is appended as semver build metadata. */
  version: string;
  /** Server instructions written for an agent. */
  instructions: string;
  prompts: PromptDef[];
  /** The variant's op input schemas (the same map the kernel got). */
  opInputs: Record<string, z.ZodType>;
  /** Ops whose tools are marked destructive. */
  destructive: RegExp;
  /** Sub-schemas emitted once under `$defs` when a tool repeats them. */
  sharedDefs?: [z.ZodType, string][];
  /** The entity-id schema whose length limits are dropped from tool schemas. */
  entityId?: z.ZodType;
}

let config: McpConfig | null = null;

export function configureMcp(c: McpConfig): void {
  config = c;
}

export function mcpConfig(): McpConfig {
  if (!config) throw new Error('@nrvo/host-node: configureMcp() was not called.');
  return config;
}
