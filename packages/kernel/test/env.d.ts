declare namespace Cloudflare {
  interface Env {
    TEST: DurableObjectNamespace<import('./worker.ts').TestObject>;
  }
}
