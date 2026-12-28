---
paths:
  - "packages/shared/src/**"
  - "apps/server/src/**"
  - "apps/web/src/lib/**"
---

# API contracts and authentication

## Compatibility

- Read [ADR 0003](../decisions/0003-api-compatibility.md) when changing API requests,
  responses, synced shapes or write/replay behavior. Review old client → new server **and**
  new client → old server; shared TypeScript types only check one build.
- Deployed previews use protocol 1. Keep `API_PROTOCOL_VERSION` and `SUPPORTED_API_PROTOCOLS`
  in `packages/shared/src/protocol.ts` unchanged for UI changes, compatible fixes and
  additions with working fallbacks.
- For an incompatible contract, increment the client protocol and server maximum. Raise the
  minimum when old clients cannot work. Add boundary tests, document the upgrade order and use a
  breaking Conventional Commit.
- Shape column changes also require the collection's `schemaVersion` bump. Changes to queued
  write formats need a lossless device migration; the protocol gate and `schemaVersion` do not
  migrate the outbox. Never clear local data or classify protocol rejection as a permanent
  write failure to resolve incompatibility.
- Only the server's own 401 ends a session (ADR 0003). `compatibleFetch` sees to that and rejects over a
  proxy's as `fetch` does without a connection. One made any other way goes by `observeSignedOut`,
  not by the status, and passes its `signal` along if it has one.
- New data routes are gated by default. Use `compatibleFetch` for client REST requests and
  `compatibleShapeFetch` for Electric. Keep bootstrap and auth requests backward compatible.

## Authentication

- All clients authenticate with Better Auth bearer tokens (`set-auth-token` header), not
  cookies, so the Android app on another origin shares the web app's code path. Only the
  signed token from `set-auth-token` works as a bearer token. The server ignores the session
  cookie, which can be another account's. A request that is answered for an account sends no
  cookies when it has no token: `compatibleFetch` sees to that, and one made any other way does
  it itself (ADR 0016).
