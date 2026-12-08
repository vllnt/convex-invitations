# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no loosening; no API
  change.

## [0.2.1] - 2026-12-02

### Fixed

- `prune` no longer fails when invites carry large `role` or `payload` values.
  Each pass now also stops once the rows it handled reach about 4 MiB and
  schedules the next pass, so it stays under Convex's per-transaction read and
  write limits and the daily cron removes every expired row over several
  passes. With rows averaging under about 20 KB (4 MiB / 200) at batch 200,
  passes are the same as before; larger rows take more, smaller passes, so a
  direct `prune` call can return a smaller first-pass count, and the same rows
  are deleted or expired in the end.
- `migrateLegacyTokens` and its daily cron no longer fail on legacy rows with
  large `role` or `payload` values. A pass now uses the same 4 MiB byte budget
  as `prune` and schedules the next pass, so every raw token is hashed in the
  end. With rows averaging under about 80 KB (4 MiB / 50) at the default batch,
  passes are the same as before; larger rows take more, smaller passes, so a
  direct `migrateLegacyTokens` call can return a smaller first-pass count, and
  every row is still hashed in the end.

Internal: the privacy check gives the same result on macOS as on Linux (unsupported pattern forms
are refused instead of silently missing); scripts run on macOS bash 3.2; CI fails red on an
invalid private-pattern secret line.

Internal: the dev-only minimatch override moves to 11.0.9 (fixes GHSA-cf2h-pxjq-68xw in dev tooling;
the published package is unchanged).

## [0.2.0] - 2026-11-28

### Changed

- **Breaking:** `issue` rejects `resourceRef`, `inviterRef` or `inviteeRef`, and `accept` rejects
  `acceptedBy`, longer than 256 characters with `INVALID_ARGUMENT`. Characters are UTF-16 code
  units, i.e. JavaScript `string.length`, so an emoji such as `"\u{1F600}"` counts as 2. A rejected
  `issue` writes no row; a rejected `accept` leaves the invite `pending`. Shorten or hash longer
  host identifiers before passing them; rows stored earlier stay readable. No call re-checks stored
  refs: such a row can still be read, accepted (with a short `acceptedBy`), revoked, expired and
  pruned, and keeps its refs unchanged, but `issue` rejects a new invite to the same long
  `resourceRef`.
- **Breaking:** `issue` rejects an empty `resourceRef`, and an `inviterRef` or `inviteeRef` given as
  `""`, with `INVALID_ARGUMENT`; `accept` rejects an empty `acceptedBy` the same way. Pass a real
  identifier, or omit the optional refs instead of passing `""`.
- **Breaking:** `issue` rejects an `expiresAt` that is `NaN`, infinite or not after the server time
  (so a `NaN`, infinite, zero or negative `ttlMs`) with `INVALID_ARGUMENT`. Before, a `NaN` or
  `Infinity` expiry stored an invitation that never expired. Pass a positive `ttlMs` or a future `expiresAt`.
- **Breaking:** `prune` rejects a `NaN` `before` or `retentionBefore` with `INVALID_ARGUMENT`
  instead of running the sweep with it. Omit the cutoff for the default, or pass a number
  (`Infinity` is still allowed).
- `getByToken` returns `null` for an empty or longer than 512 characters token instead of throwing
  `INVALID_TOKEN`, so a reactive UI can call it with a placeholder. Treat `null` as "no such invite";
  the mutations still throw `INVALID_TOKEN`.
- `engines.node` is `>=20.0.0`, the oldest Node.js any supported convex version runs on (it was
  `>=18`). The peer range `convex@^1.45.0` is unchanged.
- The README, `docs/API.md` and `llms.txt` are rewritten: an API table, an errors-and-fixes table for
  every error code, limits and gotchas, and compatibility. TSDoc covers every public export.
  `homepage` points at https://oss.vllnt.com/packages/convex-invitations, and the npm
  `description` and `keywords` are rewritten.

### Added

- The npm package ships `docs/API.md`, `CHANGELOG.md` and `llms.txt`, so the docs under
  `node_modules/@vllnt/convex-invitations/` match the installed version.

### Fixed

- `register(t)` from `@vllnt/convex-invitations/test` accepts a `convex-test` instance built from
  any host schema. It was typed to the component's own schema, so `convexTest(hostSchema, modules)`
  failed type-checking with TS2345. Runtime behaviour is unchanged.
- `@vllnt/convex-invitations/test` type-checks under `moduleResolution: nodenext` (explicit `.js`
  relative imports, Vite client types referenced).
- The published tarball no longer includes test files.
- The `Parser` and `Invitations` doc comments no longer suggest a Convex `v.*` validator's `.parse`,
  which does not exist; they show a plain `(value: unknown) => T` function.

Internal: CI, tests, a docs contract test and release tooling.

## [0.1.0] - 2026-09-01

### Added

- First release of `@vllnt/convex-invitations` — the invite → accept → expire
  flow as a Convex component.
- `issue(resourceRef, { role?, inviterRef?, inviteeRef?, payload?, ttlMs?,
  expiresAt? })` records a `pending` invitation and returns its single-use
  `token` (to deliver out of band) plus its absolute `expiresAt`; the token must
  be unique.
- `accept(token, acceptedBy)` consumes the invite (single-use, `pending →
  accepted`) and returns the grant (`resourceRef` + opaque `role`/`payload`) the
  host applies; two racing accepts yield exactly one winner.
- `revoke(token)` cancels a still-`pending` invite; `peek(token)` reads with
  read-time TTL enforcement (flips a stale pending invite to `expired`);
  `getByToken(token)` is a pure reactive read; `listPending(resourceRef,
  paginationOpts)` and `listByResourceState` page an org's invites.
- Single-use + terminal states are final: accepting or revoking an `accepted`/
  `revoked`/`expired` invite is rejected with a coded `ConvexError`, so a replayed
  link can never double-grant.
- TTL enforced on read: accepting a past-`expiresAt` invite is rejected with
  `EXPIRED` (a thrown accept does not persist a flip — `peek`/the cron sweep
  `pending → expired` instead).
- Server-sourced time: every handler stamps `createdAt`/`acceptedAt`/`revokedAt`
  from `Date.now()` inside the mutation — no caller-supplied clock.
- Typed generics: `Invitations<TRole, TPayload>` with optional `roleValidator` /
  `payloadValidator` host parsers narrowing the opaque stored `role`/`payload` at
  the client boundary on write and read — no `v.any()` dump, no unchecked cast.
  Configurable `ttlMs` and `generateToken`.
- Bounded, self-rescheduling `prune` (retention delete of terminal invites +
  TTL sweep of stale pending invites) plus a built-in daily prune cron
  (`crons.ts`); idempotent. Default TTL 7 days, default retention 30 days.
- Mount-safe: correct under multiple `app.use(component, { name })` mounts — each
  instance is sandboxed, the cron is registered per instance.
- Minimal stage: the invite (including its token) is modelled self-contained; a
  later version delegates the hashed token to `@vllnt/convex-tokens` and the
  granted membership to `@vllnt/convex-memberships`.

### Breaking

- Pending/history list pages now return token-free `InvitationMetadata` projections. Consumers that
  previously read `page[].token` must retain the one-time `issue()` result for delivery and use
  `peek(token)` / `getByToken(token)` for direct token lookup.

### Fixed

- Apply the documented 30-day default retention window to terminal invitations instead of
  deleting them on the next daily sweep.
- Reject invalid prune batch sizes to prevent infinite self-scheduling and oversized transactions.
- Store only SHA-256 invitation-token digests and remove bearer tokens from pending/history list
  projections; raw tokens are returned only when issued and accepted only for direct lookup.
- Migrate pre-upgrade raw bearer tokens opportunistically on mutation and through a bounded daily
  backfill while preserving direct lookup and duplicate detection during the transition.

### Changed

- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and expose a
  dedicated codegen script.
- Refresh all direct dependencies to their latest compatible releases for canary validation.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.
