declare namespace Cloudflare {
  interface Env {
    TEST: DurableObjectNamespace<import('./worker.ts').TestObject>;
  }
}

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Cloudflare.Env {}
}
