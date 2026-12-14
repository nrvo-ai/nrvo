declare namespace Cloudflare {
  interface Env {
    ACCOUNT: DurableObjectNamespace<import('./worker.ts').TestAccountObject>;
    TEAM: DurableObjectNamespace<import('./worker.ts').TestTeamObject>;
  }
}

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Cloudflare.Env {}
}
