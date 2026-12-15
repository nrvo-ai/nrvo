# Op tracing to PostHog: design

Date: 2026-12-15. Status: approved by the user (approach and design), written up for planning.

## Intent

The user wants to open PostHog and follow one request through nrvo: which code ran, in what order,
in which object, and how long each step took. Today PostHog gets one flat `op_ran` event per op
(`packages/host/src/analytics.ts`, sent from `routeOp`): name, duration, ok. Events have no parent
or child, so no flow can be read from them.

PostHog's Distributed Tracing (GA) ingests OpenTelemetry spans over OTLP/HTTP at
`<host>/i/v1/traces`, authenticated with the project token (`phc_…`, the same `POSTHOG_KEY` the
Workers already have) as `Authorization: Bearer`, and shows each trace as a waterfall. Spans that
carry `posthogDistinctId` link to the person.

## Goals

- One trace per incoming request (RPC, MCP, Worker route), showing:
  `router → <ObjectKind>.op(<name>) → prepare / run (transaction) / afterCommit[i] / watch wait`,
  with child spans for outbound `fetch`, calls from one Durable Object to another, outbox delivery
  and Workflow steps.
- A request that hops between objects (router → account object for the role → scoped object;
  a Workflow calling `inSpace`) stays one trace.
- `tracer.span(name, fn)` so a developer can add detail inside any op or helper.
- Off unless a PostHog key is set; never delays or fails a request (sent in `waitUntil`, every
  error swallowed), like analytics today.
- Factory and Study on Workers first (`packages/kernel`, `packages/host`, `workers/*`).

## Non-goals

- Tracing every function call (profiler territory: volume and overhead too high).
- The browser (PostHog has no browser tracing; the web app keeps posthog-js as is).
- AutoLogger and Study on Node (`kernel-pg`, `host-node` are frozen and nothing new may import
  them). A later, separate change may add the standard OpenTelemetry Node SDK there.
- Replacing `op_ran` events: product analytics keep working unchanged.

## Anti-goals (a failure even if it works)

- A span carrying an op's input, output, error message, token, cookie or query parameters.
  Attributes follow the existing analytics rule: only fixed, non-user-content fields.
- Tracing that can slow, fail or change the result of an op, or break the "`run` awaits only
  storage" rule (spans are in-memory until the request ends).
- A new dependency on the OpenTelemetry JS SDK in Workers (it assumes Node APIs and long-lived
  processes; spans are built by hand, as `analytics.ts` builds events).
- Kernel importing the host or any app (lint enforces it).

## Constraints

- Kernel may import only its own files, `zod`, `drizzle-orm`, `cloudflare:workers` and `node:*`
  (with `nodejs_compat`): `node:async_hooks` `AsyncLocalStorage` is allowed and carries the
  current span.
- An error thrown across a Durable Object RPC loses its code; results cross as envelopes. Trace
  context must cross RPC as an explicit argument, not via ALS.
- Several object instances share an isolate: no module-level mutable trace state outside ALS.
- Long-polls cannot carry an AbortSignal across RPC; a `watch` wait may last up to 55 s and its
  span must still end and export.
- Self-hosted open-compute only (no Cloudflare-hosted tracing or paid services).
- Erasable TypeScript, relative imports end in `.ts`.

## Approaches

1. **Hand-built OTLP spans in the kernel, exported per invocation (chosen).** A small tracer in
   `packages/kernel` builds spans in memory (ALS for the current span) and the host exports them
   as one OTLP/JSON POST per invocation inside `waitUntil`. Each process (router Worker, each
   Durable Object, each Workflow run) exports its own spans with the shared trace id; PostHog
   joins them. Fits the Workers runtime and the existing analytics pattern; costs a small amount
   of hand-written OTLP code.
2. **OpenTelemetry JS SDK (`@opentelemetry/sdk-trace-base` + OTLP exporter) in Workers.** Standard
   API, but its context manager and batch exporter assume Node and long-lived processes; needs
   shims for workerd, adds weight to every Worker, and gives no auto-instrumentation there anyway.
3. **More PostHog events with parent ids** (extend `op_ran`). No new endpoint, but PostHog's event
   UI cannot draw a waterfall: the user would not get a flow view.

## Design

### Kernel: `packages/kernel/src/trace.ts`

- `Span`: traceId (16 bytes hex), spanId (8 bytes hex), parentSpanId, name, kind (server,
  internal, client), start/end (ns), status (ok / error + `error.code` attribute only),
  attributes (string | number | boolean).
- `TraceContext`: `{ traceId, spanId, sampled }`, the only thing that crosses RPC or Workflow
  params; serialisable; also as a W3C `traceparent` string for HTTP.
- `Tracer` (one per invocation): `startSpan`, `span(name, fn, attrs?)` (runs `fn` inside ALS
  with the new span as current, ends it on return or throw, re-throws), `current()`,
  `context()`, and `drain(): Span[]`.
- `tracer.span` and `currentSpan()` exported for app code; when no tracer is active they just
  run `fn` (zero cost when tracing is off).
- An attribute allowlist enforced in one place: names in the `nrvo.*` namespace set by the
  kernel/host, plus `posthogDistinctId`. App code passing other attributes keeps only numbers and
  booleans (no free text), so a careless call cannot leak content.

### Kernel: `executeOp`

Inside the active tracer (none: unchanged behaviour), `executeOp` wraps:
`op <name>` (attrs: `nrvo.op`, `nrvo.op.kind`, `nrvo.surface`, `nrvo.via`, `nrvo.object.kind`, `nrvo.object.id`, `nrvo.client`), with children `prepare`, `run`
(the queue wait and the transaction, with `nrvo.queue_wait_ms`), `afterCommit[i]`, `publish`
(count), and for `watch` a `wait` span and a second `run`. On failure the span's status is error
with `nrvo.error.code` from the AppError (`internal` for anything else); no message.

Object ids: the scoped object's id is a team or space id, not user content; it goes in
`nrvo.object.id` so a trace can be filtered by team.

### Host

- **Exporter** (`packages/host/src/trace-export.ts`): turns drained spans into one OTLP/JSON
  `ExportTraceServiceRequest` (resource attrs `service.name` = app name, `service.namespace` =
  `nrvo`, `nrvo.component` = `router` | `account` | `<kind>` | `workflow`) and POSTs it to
  `<POSTHOG_HOST>/i/v1/traces` with `Authorization: Bearer <POSTHOG_KEY>` inside `waitUntil`.
  Batches over ~1 MB split; failures ignored.
- **Router Worker** (`worker.ts`): a middleware starts the root `server` span
  (`HTTP <method> <route pattern>`, never the raw path or query) and, after `next()`, exports.
  `routeOp` adds `route <op>` with child client spans for `account.roleIn` and
  `<kind>.runOp`, passing `tracer.context()` as a new trailing optional argument of `runOp` /
  `runSystemOp` / `roleIn`.
- **Object bases** (`account.ts`, `scoped.ts`): `runOp` and friends accept the optional
  `TraceContext`, start a tracer parented on it (sampled flag respected), run, then export via the
  object's `ctx.waitUntil`. The incoming `fetch` (sign-in, OAuth) reads `traceparent`.
- **Outbox**: `enqueue` stores the current `traceparent` with the message; `deliver` runs inside a
  `deliver <kind>` span parented on it, so a delivery after the op shows in the op's trace; a
  delivery from `alarm()` (retry) gets its own trace with a span link to the original.
- **Outbound fetch**: `tracedFetch` helper (client span `fetch <host>`, attrs: method, status,
  host only; injects `traceparent` so the fetch service could join later). Used by the host and
  adopted by `packages/documents` service client and Factory's GitHub client.
- **Workflows**: params gain an optional `trace` field set when the op creates the instance; the
  Workflow's `run` starts a tracer parented on it with a span per `step.do` (`step <name>`,
  attempt number), and `inSpace`-style calls pass the context on. Since a Workflow can outlive
  the request by minutes, its spans form their own long subtree of the same trace.
- **Identity**: the root span (and each object's top span) sets `posthogDistinctId` = actor user
  id (system actor: none).

### Config and sampling

- Uses the existing `POSTHOG_KEY` / `POSTHOG_HOST`. New `TRACE_SAMPLE_RATE` (0–1, default 1: a
  self-hosted install has little traffic); the head decision is made at the root and carried in
  `sampled`. `TRACE_ENABLED=false` turns tracing off while keeping analytics.
- Workers' `env.ts` (`posthogConfig`) gains the two fields; README lists them.

### Testing

Workers-pool tests (no network): a fake exporter collects spans.

- One RPC op on a scoped object → one trace id across the router and the object, with the expected
  parent chain, names and attributes; no input values appear anywhere in the exported JSON
  (assert by serialising spans and searching for the input strings).
- Failed op → error status with code, no message.
- Tracing off → no spans, behaviour unchanged (existing suites pass).
- Outbox delivery and a Workflow step parented correctly.

## Left to the builder

- Exact OTLP/JSON field encoding (ids as hex strings per the OTLP JSON mapping) and confirming
  `/i/v1/traces` accepts `application/json` with a 2xx: verify first with one hand-sent span to
  the user's PostHog project before building the rest.
- Whether DB query spans are worth adding (Drizzle's logger gives the statement but no timing);
  start with the `run` span plus a `nrvo.db.statements` count.
- Span naming details within the rules above.
- Docs: `packages/kernel/CLAUDE.md`, `packages/host/CLAUDE.md` (tracing rules, attribute
  allowlist), a short `docs/developers/tracing.md` on reading traces in PostHog.
