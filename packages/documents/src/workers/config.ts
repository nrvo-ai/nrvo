// configureDocumentsWorkers: the host the module's ops reach (set once at module load by the app).

import type { DocumentsWorkerHost } from './host.ts';

let configured: DocumentsWorkerHost | null = null;

export function configureDocumentsWorkers(host: DocumentsWorkerHost): void {
  configured = host;
}

export function documentsHost(): DocumentsWorkerHost {
  if (!configured) throw new Error('configureDocumentsWorkers was not called.');
  return configured;
}
