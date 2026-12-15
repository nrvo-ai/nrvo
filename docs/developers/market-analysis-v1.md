# Market analysis contract v1

The contract between the markets Worker (`workers/markets/src/analysis/`) and the analysis service
(`services/analysis`). The Worker is the only caller; the service never calls the Worker. A change
updates the service, the Worker's mirror and this document in one commit. This skeleton covers
signing, `/healthz` and the error shape; later tasks add their routes.

## Signing

Every route but `/healthz` is signed with a shared secret (`ANALYSIS_SECRET`). The headers are
`x-nrvo-ts` (milliseconds since the epoch, decimal) and `x-nrvo-sig`: the hex HMAC-SHA256 of

```
${method}\n${path}\n${ts}\n${sha256hex(body)}
```

`path` is the URL path without the query string; an empty body hashes the empty string. A
timestamp more than 300 s from the service's clock is refused. The TypeScript side is
`packages/kernel/src/sign.ts`, the Python side `services/analysis/src/analysis/sign.py`. Test
vector: secret `test-secret`, `POST`, `/runs`, ts `1700000000000`, body `{"a":1}` gives
`d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3`.

## GET /healthz

Unsigned. `200 {"ok": true}`.

## Errors

`{"code": string, "message": string, "permanent": boolean}`.

| Status | Meaning |
| --- | --- |
| 401 | `bad_signature`: headers missing, malformed, outside the window, or not matching |
| 422 | a permanent refusal: the same request will never succeed |
| 503 | a transient failure: retry later |
