// Importing this module registers Study's ops on Workers (the kernel's input schemas first). The
// order is the MCP tool order.
import '../kernel.ts';
import './account.ts';
import './spaces.ts';
import './changes.ts';
import './jobs.ts';
// The documents module: Study configures it as its host, then its ops register.
import '../documents.ts';
import '@nrvo/documents/workers';
// The knowledge module (the wiki): Study configures it as its host and registers its ops.
import '../knowledge.ts';
